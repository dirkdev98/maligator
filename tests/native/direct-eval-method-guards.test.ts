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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/direct-eval-method-guards.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-direct-eval-method-guards-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("method calls in a program with direct eval", () => {
	let expected: string;
	let binaries: Record<"compiled" | "interpreted", string>;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "direct-eval-method-guards",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
			evalEnabled: true,
		});
		binaries = { compiled, interpreted };
	}, 1_200_000);

	it.each(["compiled", "interpreted"] as const)(
		"follow the methods and constructors eval code reassigns in %s mode",
		(mode) => {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binaries[mode], {
						env: { MAL_HOST_GC: "1", ...stress },
						timeoutMs: 120_000,
					}),
				).toBe(expected);
			}
		},
	);

	function genericCallProbes(calls: number): number {
		const invocation = resolveHarnessExecutionInvocation(binaries.compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: {
				...process.env,
				DIRECT_EVAL_CASE: "unrelated",
				DIRECT_EVAL_CALLS: String(calls),
				MAL_PERF_STATS: "1",
			},
			encoding: "utf8",
			timeout: 60_000,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(new RegExp(`^unrelated ${calls} `, "m"));
		const report = result.stderr
			.split("\n")
			.find((line) => line.startsWith("[perf-call-cache-stats]"));
		return Number(report?.match(/ probes=(\d+)/)?.[1]);
	}

	it("keep a hot method call off generic dispatch when an unrelated eval exists", () => {
		const fewer = 10_000;
		const more = 30_000;
		// The eval's own compilation dispatches about the same calls in both runs.
		const extra = genericCallProbes(more) - genericCallProbes(fewer);
		expect(extra).toBeLessThan((more - fewer) / 8);
	});
});
