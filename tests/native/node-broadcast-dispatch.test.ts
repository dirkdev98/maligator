import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

let outDir: string | undefined;
let binary: string;

beforeAll(() => {
	outDir = mkdtempSync(join(tmpdir(), "mal-broadcast-dispatch-"));
	binary = buildNativeBinary({
		fixture: "tests/local/node-broadcast-dispatch/main.mjs",
		name: "node-broadcast-dispatch",
		outDir,
		compiled: true,
	});
}, 300_000);

afterAll(() => {
	if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
});

function dispatch(caseName: string): string {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, [...invocation.args, caseName], {
		encoding: "utf8",
		timeout: scaledNativeRunTimeoutMs(60_000),
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr).toBe(0);
	return result.stdout.trim();
}

test("posts to the original name when serialization closes the sender", () => {
	expect(dispatch("sender-close")).toBe("posted during close");
}, 120_000);

test("dispatches worker broadcasts in creation order and skips closed destinations", () => {
	expect(dispatch("worker-order")).toBe(
		"first:older first:older first:one last:one first:two last:two",
	);
}, 120_000);

test.runIf(process.platform === "linux" && process.env.MAL_ASAN !== "1")(
	"reports allocation failure before delivering any broadcast",
	() => {
		const fixture = buildNativeBinary({
			fixture: "tests/local/node-broadcast-allocation.mjs",
			mainFile: "tests/native/fixtures/broadcast-allocation.c",
			name: "node-broadcast-allocation",
			outDir,
		});
		expect(runToStdout(fixture)).toBe(
			'Out of memory\nOut of memory\n[[0,"ready"],[1,"ready"],[2,"ready"],[3,"ready"],[4,"ready"]]\n',
		);
	},
	120_000,
);
