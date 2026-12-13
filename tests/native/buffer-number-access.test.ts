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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-buffer-number-access-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("performs fixed-width numeric accessors directly for every way of making a Buffer", () => {
	const fixture = "tests/local/node-buffer-number-access.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const [, fast, checked] = expected.match(/^expected fast=(\d+) checked=(\d+)$/m) ?? [];
	expect(fast).toBeDefined();
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-buffer-number-access",
		mainFile: HOST_MAIN,
		outDir,
		environment: { ...process.env, MAL_PERF_STATS: "1" },
	});
	// Compiled call sites perform the access themselves; the interpreter reaches the
	// method's own direct path. Either way only the declined calls are checked.
	for (const [backend, binary, counts] of [
		["compiled", pair.compiled, [fast, "0", checked]],
		["interpreted", pair.interpreted, ["0", fast, checked]],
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
		expect(observed?.slice(1), backend).toEqual(counts);
	}
});
