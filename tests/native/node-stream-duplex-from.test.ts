import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURE = "tests/local/node-stream-duplex-from/main.mjs";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput(["--no-deprecation", FIXTURE]);
});

for (const compiled of [true, false]) {
	describe(`node:stream Duplex.from (compiled=${compiled})`, () => {
		let outDir: string | undefined;
		let binary: string;
		beforeAll(() => {
			outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-stream-duplex-from-"));
			binary = buildNativeBinary({
				fixture: FIXTURE,
				name: `node-stream-duplex-from-${compiled ? "compiled" : "interpreted"}`,
				outDir,
				compiled,
			});
		});
		afterAll(() => {
			if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
		});
		test(`wraps every body kind with the output Node prints (compiled=${compiled})`, () => {
			const invocation = resolveHarnessExecutionInvocation(binary);
			const result = spawnSync(invocation.executable, invocation.args, {
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(60_000),
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.split("\n")).toEqual(expected.split("\n"));
		}, 300_000);
	});
}
