import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/super-getter-exact-probe.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-super-getter-probe-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("super getter probes", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "super-getter-probe",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	}, 600_000);

	it("call the current super getter as the base's accessor is redefined, removed and reparented", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	});

	it("serve a steady super getter probe from the base object's row", () => {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(60_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
		const stats = /^\[perf-ic-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
		const counter = (name: string) =>
			Number(new RegExp(`\\b${name}=(\\d+)`).exec(stats)?.[1]);
		// Each call's first 150 reads pass two super probes on unchanged bases.
		expect(counter("accessor_probe_exact_hits")).toBeGreaterThan(3 * 150);
	});
});
