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

const fixture = "tests/local/loop-try-catch-regions.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-loop-try-catch-regions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("numeric loops whose body a try/catch protects", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "loop-try-catch-regions",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
		expected = nodeReferenceOutput([fixture]);
	});

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`catches each throwing iteration once, as Node does, in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		});
	}

	it("runs the protected loops as numeric regions", () => {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, [...invocation.args, "regions"], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toBe(nodeReferenceOutput([fixture, "regions"]));
		const admissions = Number(
			result.stderr.match(/\[perf-loop-invariant-stats\] admissions=(\d+)/)?.[1],
		);
		const loops = Number(result.stdout.match(/\bloops=(\d+)/)?.[1]);
		expectMissingOptimization("specialize numeric loop regions", () => {
			expect(admissions).toBeGreaterThanOrEqual(loops);
		});
	});
});
