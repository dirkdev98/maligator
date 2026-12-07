import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/array-iterator-protocol.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-array-iterator-protocol-"));

describe("generated Array for-of protocol", () => {
	let binary: string;
	let expected: string;

	beforeAll(() => {
		binary = buildNativeBinary({ fixture, name: "array-iterator-protocol", outDir });
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	}, 600_000);
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("observes dynamic length, inherited holes, and iterator overrides", () => {
		expect(runToStdout(binary)).toBe(expected);
	});

	it("keeps iterator state across collection and callbacks under GC stress", () => {
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	});
	it("reuses the own iterator row while observing replacements and accessors", () => {
		const fixture = "tests/local/iterator-own-method.mjs";
		const environment = { ...process.env, MAL_PERF_STATS: "1" };
		const probe = buildNativeBinary({
			fixture,
			name: "iterator-own-method",
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			production: true,
			environment,
			outDir,
		});
		function tableLookups(iterations: number): number {
			const args = [String(iterations)];
			const expected = execFileSync(process.execPath, [fixture, ...args], {
				encoding: "utf8",
			});
			const run = resolveHarnessExecutionInvocation(probe);
			const result = spawnSync(run.executable, [...run.args, ...args], {
				encoding: "utf8",
				env: environment,
				timeout: 60_000,
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(expected);
			const lookups = /^\[perf-table-stats\] role=object lookups=(\d+)/m.exec(
				result.stderr,
			);
			expect(lookups).not.toBeNull();
			return Number(lookups![1]);
		}
		const extraTraversals = 249;
		const first = tableLookups(1);
		expect(tableLookups(1 + extraTraversals) - first).toBeLessThan(extraTraversals);
	});
});
