import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

const fixture = "tests/local/native-callback-transport.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-callback-transport-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("typed builtin callback transport", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "native-callback-transport",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			mainFile: HOST_MAIN,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves guard hits, coercing misses, captures, snapshots, nesting, and throws", () => {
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

	it("executes both typed callback hits and canonical fallback in the compiled product", () => {
		const result = spawnSync(compiled, [], {
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, MAL_HOST_GC: "1", MAL_PERF_STATS: "1" },
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toBe(expected);
		expectMissingOptimization("pass numbers unboxed to known functions", () => {
			expect(
				Number(result.stderr.match(/iteration_typed_callback_hits=(\d+)/)?.[1] ?? 0),
			).toBeGreaterThan(0);
			expect(
				Number(result.stderr.match(/iteration_typed_callback_fallbacks=(\d+)/)?.[1] ?? 0),
			).toBeGreaterThan(0);
		});
	});
});
