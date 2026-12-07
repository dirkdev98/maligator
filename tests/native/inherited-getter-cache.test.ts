import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/inherited-getter-cache.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-inherited-getter-cache-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("inherited getter cache rows", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		compiled = buildNativeBinary({
			fixture,
			name: "inherited-getter-cache",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "inherited-getter-cache-ni",
			compiled: false,
			outDir,
		});
	}, 600_000);

	it("calls the current getter on every read as the chain changes", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("keeps getter rows sound when collections finalize prototypes", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	});

	it("keeps a site's own-field row while another record's getter alternates with it", () => {
		const binary = buildNativeBinary({
			fixture,
			name: "inherited-getter-cache-perf",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
		const rounds = Number(/^alternating \d+ calls (\d+) /m.exec(expected)?.[1]);
		const stats = /^\[perf-ic-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
		const fills = Number(/\binherited_getter_fills=(\d+)/.exec(stats)?.[1]);
		// Refilling the site for each getter read would take at least one fill per round.
		expect(fills).toBeLessThan(rounds / 10);
	}, 600_000);
});
