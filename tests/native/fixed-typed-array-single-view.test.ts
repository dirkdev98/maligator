import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
const fixture = "tests/local/fixed-typed-array-single-view.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-typed-single-view-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("two-access TypedArray storage regions", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves single-view updates, copies, aliasing and fallback under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-single-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			});
			for (const [name, count] of [
				["inplace", 1],
				["copy", 2],
				["shift", 1],
			] as const) {
				const fn = pair.programImage.native.functions.find(
					(fn) =>
						String.fromCharCode(
							...(pair.programImage.runtime.stringConstants[fn.body.nameStringIndex] ??
								[]),
						) === name,
				)!;
				expect(
					fn.storage!.numericLoopRegions.some(
						(plan) => plan.kind === "fixed-numeric" && plan.views.length === count,
					),
					name,
				).toBe(true);
			}
			for (const mode of ["inplace", "copy", "shift", "fallback"]) {
				const env = { MAL_HOST_GC: "1", TYPED_SINGLE_KIND: mode };
				const expected = execFileSync(process.execPath, ["--expose-gc", fixture], {
					encoding: "utf8",
					env: { ...process.env, ...env },
				});
				for (const target of [pair.compiled, pair.interpreted])
					expect(
						runToStdout(target, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60000 }),
					).toBe(expected);
				const run = spawnSync(pair.compiled, [], {
					encoding: "utf8",
					timeout: 60000,
					env: { ...process.env, ...env, MAL_PERF_STATS: "1" },
				});
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe(expected);
				const count = Number(
					run.stderr.match(/\[perf-typed-array-region-stats\] admissions=(\d+)/)?.[1] ??
						-1,
				);
				if (mode !== "fallback") expect(count).toBeGreaterThan(0);
			}
		},
		600000,
	);
});

it("specializes waitable Int32 loops and preserves Atomics results on other inputs", () => {
	const fixture = "tests/local/waitable-typed-array-region.mjs";
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "waitable-typed-array-region",
		outDir,
		mainFile: HOST_MAIN,
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
		environment: { ...process.env, MAL_PERF_STATS: "1" },
	});
	const compiled = resolveHarnessExecutionInvocation(pair.compiled);
	for (const operation of ["wait", "notify"]) {
		const env = { ...process.env, MAL_PERF_STATS: "1", ATOMIC_REGION: operation };
		const expected = execFileSync(process.execPath, [fixture], { env, encoding: "utf8" });
		expect(runToStdout(pair.interpreted, { env: { ATOMIC_REGION: operation } })).toBe(
			expected,
		);
		const run = spawnSync(compiled.executable, compiled.args, { env, encoding: "utf8" });
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toBe(expected);
		const admissions = run.stderr.match(
			/\[perf-typed-array-region-stats\] .*expected_regions=(\d+)/,
		);
		expect(Number(admissions?.[1]), operation).toBeGreaterThan(0);
	}
});
