import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";

const outDir = mkdtempSync(
	path.join(os.tmpdir(), "mal-interpreter-call-cache-p1-item9-"),
);
const expected = ["interpreter-call-cache-p1-item9 PASS"];
const compilerStressEnv = { MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" };
const perfEnvironment = { ...process.env, MAL_PERF_STATS: "1" };

describe("bounded interpreter call-site cache", () => {
	let interpreted: string;
	let mixed: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/interpreter-call-cache-p1-item9.js",
			name: "interpreter-call-cache-p1-item9",
			outDir,
			environment: perfEnvironment,
			evalEnabled: true,
			realmsEnabled: true,
		});
		interpreted = pair.interpreted;
		mixed = pair.compiled;
	});

	it("preserves direct interpreted calls, eval splices, and fallback semantics", () => {
		assertExactLines(
			runToStdout(interpreted, { env: { MAL_HOST_GC: "1" }, timeoutMs: 60_000 }),
			expected,
		);
	});

	it.each(["direct", "bound"] as const)(
		"attributes in-loop calls and returns for a %s callee",
		(kind) => {
			const { executable, args } = resolveHarnessExecutionInvocation(interpreted);
			const result = spawnSync(executable, args, {
				encoding: "utf-8",
				env: {
					...perfEnvironment,
					MAL_PERF_CONTROL: "1",
					MAL_TEST_INLINE_CALL: kind,
				},
				timeout: 60_000,
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr).toBe(0);
			assertExactLines(result.stdout, expected);
			const line = result.stderr.match(/^\[perf-interpreter-stats\].*$/m)?.[0];
			if (line === undefined)
				throw new Error(`Missing interpreter stats:\n${result.stderr}`);
			for (const name of ["inline_call_entries", "inline_call_returns"]) {
				const count = Number(line.match(new RegExp(` ${name}=(\\d+)\\b`))?.[1]);
				if (kind === "direct") {
					expectMissingOptimization(
						"inline portable calls into the dispatch loop",
						() => {
							expect(count, name).toBeGreaterThan(0);
						},
					);
				} else expect(count, name).toBe(0);
			}
		},
	);

	it("falls back from interpreted eval code to compiled callees", () => {
		assertExactLines(
			runToStdout(mixed, { env: { MAL_HOST_GC: "1" }, timeoutMs: 60_000 }),
			expected,
		);
	});

	it("keeps epoch-guarded identities safe under GC stress", () => {
		assertExactLines(
			runToStdout(interpreted, {
				env: { MAL_HOST_GC: "1", ...compilerStressEnv },
				timeoutMs: 60_000,
			}),
			expected,
		);
	});
});
