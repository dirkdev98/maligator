import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

for (const compiled of [true, false]) {
	it(`owns transfers, shares memory and schedules cancellable tasks (${compiled ? "native" : "interpreted"})`, () => {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-workers-"));
		try {
			const binary = buildNativeBinary({
				fixture: "tests/local/workers/main.mjs",
				name: `workers-${compiled ? "native" : "interpreted"}`,
				outDir,
				compiled,
			});
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 30_000 })).toBe(
				"workers PASS\n",
			);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 300_000);
}

for (const compiled of [true, false]) {
	it(`runs unmodified Tinypool with its default Atomics protocol (${compiled ? "native" : "interpreted"})`, () => {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-tinypool-"));
		try {
			const binary = buildNativeBinary({
				fixture: "tests/local/tinypool-workers/main.mjs",
				name: `tinypool-workers-${compiled ? "native" : "interpreted"}`,
				outDir,
				compiled,
			});
			const invocation = resolveHarnessExecutionInvocation(binary);
			const result = spawnSync(invocation.executable, invocation.args, {
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(30_000),
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr || result.stdout).toBe(0);
			expect(result.stderr).toBe("");
			expect(result.stdout).toBe("tinypool-workers PASS\n");
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 300_000);
}

describe("compiled coroutine shutdown", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-coroutine-shutdown-"));
	let invocation: ReturnType<typeof resolveHarnessExecutionInvocation>;
	beforeAll(() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/coroutine-shutdown/main.mjs",
			name: "coroutine-shutdown",
			outDir,
		});
		invocation = resolveHarnessExecutionInvocation(binary);
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each([
		["main", "started\n"],
		["suspended", "started\nexit 0\n"],
		["resuming", "started\nexit 7\n"],
	])(
		"frees compiled async buffers at %s shutdown",
		(mode, stdout) => {
			const result = spawnSync(
				invocation.executable,
				[...invocation.args, mode, "a", "b", "c"],
				{
					env: { ...process.env, MAL_GC_AT_EXIT: "1", MAL_COROUTINE_STATS: "1" },
					encoding: "utf8",
					timeout: scaledNativeRunTimeoutMs(30_000),
				},
			);
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(stdout);
			const reports = [
				...result.stderr.matchAll(
					/^\[coroutine-teardown\] requests=(\d+) allocations=(\d+) reuses=\d+ releases=(\d+) pooled=\d+ dropped=\d+ frees=(\d+)$/gm,
				),
			];
			expect(reports, result.stderr).toHaveLength(mode === "main" ? 1 : 2);
			expect(Number(reports[0]?.[2]), result.stderr).toBeGreaterThan(0);
			for (const [report, requests, allocations, releases, frees] of reports) {
				expect(releases, report).toBe(requests);
				expect(frees, report).toBe(allocations);
			}
		},
		300_000,
	);
});
