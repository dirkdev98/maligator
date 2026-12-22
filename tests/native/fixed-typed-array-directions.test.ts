import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const fixture = "tests/local/fixed-typed-array-directions.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-typed-directions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("directed TypedArray storage regions", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves descending and inclusive ranges, aliasing and fallback under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-directions-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			});
			for (const mode of ["reverse", "inclusive", "stride", "fallback"]) {
				const env = { MAL_HOST_GC: "1", TYPED_DIRECTION_KIND: mode };
				const expected = nodeReferenceOutput(["--expose-gc", fixture], {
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
				if (mode !== "fallback")
					expectMissingOptimization(
						"specialize loops over fixed typed array storage",
						() => {
							expect(count).toBeGreaterThan(0);
						},
					);
			}
		},
		600000,
	);
});
