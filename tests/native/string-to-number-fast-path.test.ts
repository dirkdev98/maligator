import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-to-number-fast-path.mjs";
const PERF_ENV = { ...process.env, MAL_PERF_STATS: "1" };

function smallDecimalNumbers(binary: string): number {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, invocation.args, {
		env: PERF_ENV,
		encoding: "utf-8",
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
	const line = result.stderr
		.split("\n")
		.find((candidate) => candidate.startsWith("[perf-string-to-number-stats]"));
	return Number(line?.match(/small_decimal=([0-9]+)/)?.[1]);
}

it("converts numeric text like Node across every StringToNumber caller and string storage", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-to-number-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		for (const primordials of ["locked", "mutable"] as const) {
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `string-to-number-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
				environment: PERF_ENV,
			});
			for (const binary of [interpreted, compiled]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(smallDecimalNumbers(binary)).toBeGreaterThan(0);
			}
			expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);
