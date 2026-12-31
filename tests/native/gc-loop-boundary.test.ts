import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

describe("collections that wait for the end of a turn", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-gc-loop-boundary-"));
	let invocation: ReturnType<typeof resolveHarnessExecutionInvocation>;
	beforeAll(() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/gc-loop-boundary.mjs",
			name: "gc-loop-boundary",
			outDir,
		});
		invocation = resolveHarnessExecutionInvocation(binary);
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	function statistics(turns: number, nodes: number): (name: string) => number {
		const result = spawnSync(
			invocation.executable,
			[...invocation.args, String(turns), String(nodes)],
			{
				env: { ...process.env, MAL_GC_STATS: "1", MAL_GC_STRESS: "0" },
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(60_000),
			},
		);
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		return (name) =>
			Number(new RegExp(`\\b${name}=(\\d+)`).exec(result.stderr)?.[1] ?? Number.NaN);
	}

	it("doesn't promote a tree that dies when its turn of the loop ends", () => {
		const statistic = statistics(100, 60_000);
		expect(statistic("promoted_bytes")).toBeLessThan(statistic("allocated_bytes") / 50);
	});

	it("still collects during a turn that takes too long", () => {
		expect(statistics(1, 2_000_000)("minor")).toBeGreaterThan(1);
	});
});
