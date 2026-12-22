import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-object-values-snapshot-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Object enumeration snapshots", () => {
	it.each(
		(["mutable", "locked"] as const).flatMap((primordials) =>
			["values-snapshot", "enumeration-handlers"].map((kind) => ({
				primordials,
				kind,
				fixture: `tests/local/object-${kind}.js`,
			})),
		),
	)(
		"preserves eager values, roots, fallback effects and materialized observers in $kind under $primordials primordials",
		({ primordials, kind, fixture }) => {
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, MAL_PRIMORDIALS: primordials },
			});
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `object-${kind}-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, {
							env: { MAL_HOST_GC: "1", MAL_PRIMORDIALS: primordials, ...stress },
							timeoutMs: 60000,
						}),
					).toBe(expected);
			const measured = spawnSync(pair.compiled, [], {
				encoding: "utf8",
				timeout: 60000,
				env: {
					...process.env,
					MAL_HOST_GC: "1",
					MAL_PRIMORDIALS: primordials,
					MAL_PERF_STATS: "1",
				},
			});
			expect(measured.status, measured.stderr).toBe(0);
			expect(measured.stdout).toBe(expected);
			const stats = measured.stderr.match(
				/\[perf-object-values-snapshot-stats\] admissions=(\d+) materializations=(\d+)/,
			);
			expect(stats).not.toBeNull();
			expectMissingOptimization("skip results the caller does not consume", () => {
				expect(Number(stats![1])).toBeGreaterThan(0);
				expect(Number(stats![2])).toBeGreaterThan(0);
			});
			if (kind === "enumeration-handlers") {
				const keys = measured.stderr.match(
					/\[perf-object-keys-snapshot-stats\] admissions=(\d+) materializations=(\d+)/,
				)!;
				expect(keys).not.toBeNull();
				expectMissingOptimization("skip results the caller does not consume", () => {
					for (const counts of [stats!, keys]) {
						expect(Number(counts[1])).toBeGreaterThanOrEqual(16);
						expect(Number(counts[2])).toBeGreaterThanOrEqual(8);
					}
				});
			}
		},
		600000,
	);
});
