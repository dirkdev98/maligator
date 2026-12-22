import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const fixture = "tests/local/fixed-typed-array-reductions.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-typed-reductions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("read-only and larger TypedArray regions", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves reductions, view bounds, alias order and fallback under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-reductions-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			});
			for (const mode of ["reduce", "wide", "lanes", "fallback", "immutable"]) {
				const env = {
					TYPED_REDUCTION_KIND: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
					MAL_PERF_STATS: "1",
				};
				const expected =
					mode === "immutable"
						? '["immutable",["immutable PASS"]]\n'
						: nodeReferenceOutput(["--expose-gc", fixture], {
								env: { ...process.env, ...env },
								timeout: 15000,
							});
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const invocation = resolveHarnessExecutionInvocation(target);
					const run = spawnSync(invocation.executable, invocation.args, {
						encoding: "utf8",
						timeout: 60000,
						env: { ...process.env, ...env, ...STRESS_ENV },
					});
					const context = `${primordials} ${backend} ${mode}`;
					expect(run.status, `${context}: ${run.stderr}`).toBe(0);
					expect(run.stdout, context).toBe(expected);
					if (backend === "compiled" && mode !== "fallback") {
						const stats = run.stderr.match(
							/\[perf-typed-array-region-stats\] admissions=(\d+)/,
						);
						expect(stats, `${context}: ${run.stderr}`).not.toBeNull();
						expectMissingOptimization(
							"specialize loops over fixed typed array storage",
							() => {
								expect(Number(stats![1]), context).toBeGreaterThan(0);
							},
						);
					}
				}
			}
		},
		600000,
	);
});
