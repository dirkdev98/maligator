import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-collection-for-of-deferred-"));

function counter(line: string, name: string): number {
	const match = new RegExp(`\\b${name}=(\\d+)`).exec(line);
	if (match === null) throw new Error(`missing ${name} in ${line}`);
	return Number(match[1]);
}

describe("Set and Map for-of without an allocated iterator", () => {
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		const fixture = "tests/local/collection-for-of-deferred.js";
		expected = nodeReferenceOutput([fixture]);
		assertResultPass(expected);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "collection-for-of-deferred",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
	}, 600_000);

	it("iterates Sets and Maps through the frame cursor until a close can observe it", () => {
		const result = spawnSync(compiled, [], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf-8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		assertResultPass(result.stdout);
		const line =
			result.stderr
				.split("\n")
				.find((candidate) => candidate.startsWith("[perf-map-stats]")) ?? "";
		expectMissingOptimization("defer iterator allocation", () => {
			expect(counter(line, "deferred_collection_iterators")).toBeGreaterThanOrEqual(2000);
			expect(counter(line, "deferred_collection_materializations")).toBe(1);
			// The churn loop alone would allocate 2000 iterators on the generic path.
			expect(counter(line, "iterator_objects")).toBeLessThan(100);
		});
	});

	it("preserves semantics under compiled GC stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	});

	it("preserves interpreted semantics", () => {
		expect(runToStdout(interpreted)).toBe(expected);
	});
});
