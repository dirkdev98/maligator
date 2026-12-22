import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-indexed-loop.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-indexed-loop-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("indexed loops over primitive strings", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "string-indexed-loop",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
		expected = nodeReferenceOutput([fixture]);
	});

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`reads code units like a String exotic object in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		});
	}

	it("admits string receivers into the specialized loop", () => {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toBe(expected);
		const admissions = Number(
			result.stderr.match(/\bload_string_loop_length_hits=(\d+)/)?.[1],
		);
		const loops = Number(result.stdout.match(/\bloops=(\d+)/)?.[1]);
		expectMissingOptimization("specialize indexed loops over primitive strings", () => {
			expect(admissions).toBeGreaterThanOrEqual(loops);
		});
	});
});
