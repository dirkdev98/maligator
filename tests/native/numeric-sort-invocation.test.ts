import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/numeric-sort-invocation.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-numeric-sort-invocation-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("numeric sort invocation contracts", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "numeric-sort-invocation",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves arguments, live captures, activation identity, re-entry and throws", () => {
		for (const binary of [compiled, interpreted]) {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binary, {
						env: { MAL_HOST_GC: "1", ...stress },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
			}
		}
	});

	it("executes selected comparator entries", () => {
		const result = spawnSync(compiled, [], {
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, MAL_HOST_GC: "1", MAL_PERF_STATS: "1" },
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
		expectMissingOptimization("call known functions without the generic entry", () => {
			expect(
				Number(result.stderr.match(/numeric_sort_callback_calls=(\d+)/)?.[1] ?? 0),
			).toBeGreaterThan(0);
		});
	});
});
