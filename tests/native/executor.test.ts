import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-executor-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture: "tests/local/fibertest_stub.js",
		name: "executor",
		mainFile: "runtime/executor_test_main.c",
		outDir,
	});
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("keeps helper ownership bounded and drains cleanup on native workers", () => {
	expect(runToStdout(binary, { env: { UV_THREADPOOL_SIZE: "4" } })).toBe(
		"executor PASS\n",
	);
});

it.each([
	{ workers: "1", scenario: "wakes the only worker and drains queued bursts" },
	{
		workers: "6",
		scenario: "wakes parked workers and recruits the full pool for bursts",
	},
])("$scenario", ({ workers }) => {
	expect(
		runToStdout(binary, {
			env: { UV_THREADPOOL_SIZE: workers, MAL_EXECUTOR_STRESS_WAKEUPS: "1" },
		}),
	).toBe("executor wakeups PASS\n");
});
