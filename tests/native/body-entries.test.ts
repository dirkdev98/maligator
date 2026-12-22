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

const fixture = "tests/local/body-entries.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-body-entries-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function perfCounter(stderr: string, name: string): number {
	const line = stderr
		.split("\n")
		.find((candidate) => candidate.startsWith("[perf-call-cache-stats]"));
	return Number(line?.match(new RegExp(`\\b${name}=([0-9]+)`))?.[1] ?? Number.NaN);
}

describe("native body entries", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture,
			name: "body-entries",
			config: resolveBuildConfig({}),
			outDir,
			mainFile: HOST_MAIN,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
	}, 600_000);

	it("keeps call and construct semantics for known-target calls under GC stress", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary, { env: { MAL_HOST_GC: "1" } })).toBe(expected);
			expect(
				runToStdout(binary, {
					env: { MAL_HOST_GC: "1", ...STRESS_ENV },
					timeoutMs: 60_000,
				}),
			).toBe(expected);
		}
	});

	it("enters bodies directly from known-target calls and through adapters otherwise", () => {
		const result = spawnSync(compiled, [], {
			encoding: "utf8",
			env: { ...process.env, MAL_PERF_STATS: "1" },
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expectMissingOptimization("call known functions without the generic entry", () => {
			expect(perfCounter(result.stderr, "body_entry_calls")).toBeGreaterThan(0);
			expect(perfCounter(result.stderr, "body_entry_adapter_calls")).toBeGreaterThan(0);
		});
	});
});
