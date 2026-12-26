import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURE = "tests/local/node-stream-read/main.mjs";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput(["--no-deprecation", FIXTURE]);
});

for (const compiled of [true, false]) {
	describe(`node:stream Readable.read (compiled=${compiled})`, () => {
		let outDir: string | undefined;
		let binary: string;
		beforeAll(() => {
			outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-stream-read-"));
			binary = buildNativeBinary({
				fixture: FIXTURE,
				name: `node-stream-read-${compiled ? "compiled" : "interpreted"}`,
				outDir,
				compiled,
			});
		});
		afterAll(() => {
			if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
		});
		test.each([
			{ mode: "normal", env: {} },
			{ mode: "GC stress", env: STRESS_ENV },
		])(
			"preserves Readable reads and initial flow ordering with $mode",
			({ env }) => {
				const invocation = resolveHarnessExecutionInvocation(binary);
				const result = spawnSync(invocation.executable, invocation.args, {
					env: { ...process.env, ...env },
					encoding: "utf8",
					timeout: scaledNativeRunTimeoutMs(60_000),
				});
				if (result.error !== undefined) throw result.error;
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout.split("\n")).toEqual(expected.split("\n"));
			},
			300_000,
		);
	});
}
