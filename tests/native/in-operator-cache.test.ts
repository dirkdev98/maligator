import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/in-operator-cache.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-in-operator-cache-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("cached in-operator answers", () => {
	let compiled: string;
	let counting: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		// A runtime that counts answers every question in C, which leaves the code that answers
		// without it to the plain build.
		compiled = buildNativeBinary({
			fixture,
			name: "in-operator-cache-plain",
			compiled: true,
			outDir,
			nativeStackRoots: "precise",
		});
		({ compiled: counting, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "in-operator-cache",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
		expected = nodeReferenceOutput([fixture]);
	});

	for (const mode of ["compiled", "counting", "interpreted"] as const) {
		it(`follows prototype, shape, proxy, and key changes in ${mode} mode`, () => {
			const binary = { compiled, counting, interpreted }[mode];
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		});
	}

	it("answers repeated misses on objects, classes and built-in prototypes from the cache", () => {
		for (const binary of [counting, interpreted]) {
			const invocation = resolveHarnessExecutionInvocation(binary);
			// A row is picked by the addresses of the shape and the key, which differ per run. Two
			// keys of the loop that share a row keep replacing each other for that whole run.
			const shares = Array.from({ length: 6 }, () => {
				const result = spawnSync(invocation.executable, invocation.args, {
					env: { ...process.env, MAL_PERF_STATS: "1" },
					encoding: "utf8",
				});
				expect(result.status, result.stderr || result.stdout).toBe(0);
				expect(result.stdout).toBe(expected);
				const hits = Number(result.stderr.match(/\bhas_cache_hits=(\d+)/)?.[1]);
				return hits / Number(result.stdout.match(/\brepeatedMisses=(\d+)/)?.[1]);
			});
			// Each distinct key fills once; every later repetition is answered by its row.
			expect(Math.max(...shares)).toBeGreaterThanOrEqual(0.99);
		}
	});
});
