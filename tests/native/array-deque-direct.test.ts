import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	HOST_MAIN,
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-deque-direct-"));
const fixture = "tests/local/array-deque-direct.js";
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function field(line: string, name: string): number {
	return Number(line.match(new RegExp(`(?:^|\\s)${name}=([0-9]+)`))?.[1] ?? 0);
}

describe("direct Array pop, shift and unshift", () => {
	let compiled: string;
	let interpreted: string;
	let nodeOutput: string;
	let stats: string;
	beforeAll(() => {
		nodeOutput = nodeReferenceOutput([fixture]);
		assertResultPass(nodeOutput);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-deque-direct",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
		const result = spawnSync(compiled, [], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf-8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		stats = result.stderr;
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`preserves Array semantics in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(nodeOutput);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(nodeOutput);
		});
	}

	it("applies dense deque operations without a call frame", () => {
		const line = stats
			.split("\n")
			.find((candidate) => candidate.startsWith("[perf-array-stats]"));
		expect(line).toBeDefined();
		const expected = nodeOutput.match(/^dense-deque-operations (\d+)$/m);
		expectMissingOptimization("call dense Array deque operations directly", () => {
			expect(field(line ?? "", "deque_direct_hits")).toBeGreaterThanOrEqual(
				Number(expected?.[1]),
			);
		});
	});

	it("loads unshadowed stack methods from the intrinsic Array prototype", () => {
		expectMissingOptimization(
			"capture Array methods from their intrinsic prototype",
			() => {
				expect(stats).toMatch(/^\[perf-array-method-stats\] captures=[1-9]\d*$/m);
			},
		);
	});
});
