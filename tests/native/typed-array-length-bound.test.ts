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

const fixture = "tests/local/typed-array-length-bound.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-typed-length-bound-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("TypedArray loops bounded by their length", () => {
	it.each(["mutable", "locked"] as const)(
		"read and write fixed views directly while the length getter stays intrinsic (%s primordials)",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-length-bound-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			});
			const node = nodeReferenceOutput([fixture]);
			// Locked primordials reject redefining the intrinsic getter.
			const expected =
				primordials === "locked"
					? node.replace('["replaced",1]', '["replaced","TypeError"]')
					: node;
			const measured = spawnSync(pair.compiled, [], {
				encoding: "utf8",
				timeout: 60000,
				env: { ...process.env, MAL_PERF_STATS: "1" },
			});
			expect(measured.status, measured.stderr).toBe(0);
			expect(measured.stdout).toBe(expected);
			expectMissingOptimization("specialize loops over fixed typed array storage", () => {
				expect(
					Number(
						measured.stderr.match(
							/\[perf-typed-array-region-stats\] admissions=(\d+)/,
						)?.[1] ?? 0,
					),
				).toBeGreaterThan(0);
			});
			for (const binary of [pair.compiled, pair.interpreted])
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		},
		600000,
	);
});
