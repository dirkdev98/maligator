import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-buffer-number-access-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("performs fixed-width numeric accessors directly for every way of making a Buffer", () => {
	const fixture = "tests/local/node-buffer-number-access.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const [, fast, checked] = expected.match(/^expected fast=(\d+) checked=(\d+)$/m) ?? [];
	expect(fast).toBeDefined();
	expect(checked).toBeDefined();
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-buffer-number-access",
		mainFile: HOST_MAIN,
		outDir,
		environment: { ...process.env, MAL_PERF_STATS: "1" },
	});
	for (const [backend, binary] of [
		["compiled", pair.compiled],
		["interpreted", pair.interpreted],
	] as const) {
		const invocation = resolveHarnessExecutionInvocation(binary);
		const run = spawnSync(invocation.executable, [...invocation.args], {
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, MAL_PERF_STATS: "1" },
		});
		expect(run.status, `${backend}: ${run.stderr}`).toBe(0);
		expect(run.stdout, backend).toBe(expected);
		const observed = run.stderr.match(
			/\[perf-buffer-number-access-stats\] direct=(\d+) fast=(\d+) checked=(\d+)/,
		);
		expect(observed, backend).not.toBeNull();
		const [, direct, builtin, slow] = observed!;
		expect(Number(direct) + Number(builtin), backend).toBe(Number(fast));
		expect(slow, backend).toBe(checked);
		if (backend === "compiled") {
			expectMissingOptimization("inline fixed-width Buffer accesses", () => {
				expect(direct).toBe(fast);
			});
		}
	}
});
