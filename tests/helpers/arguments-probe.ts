import { spawnSync } from "node:child_process";
import { expect } from "vitest";
import {
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

export function runArgumentsProbe(binary: string): { stdout: string; objects: number } {
	const { executable, args } = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(executable, args, {
		env: { ...process.env, MAL_PERF_STATS: "1" },
		encoding: "utf8",
		timeout: scaledNativeRunTimeoutMs(),
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr || result.stdout).toBe(0);
	const line = result.stderr
		.split("\n")
		.find((candidate) => candidate.startsWith("[perf-arguments-stats]"));
	return {
		stdout: result.stdout,
		objects: Number(line?.match(/(?:^|\s)objects=([0-9]+)/)?.[1]),
	};
}
