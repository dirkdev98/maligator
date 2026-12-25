import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-uncaught.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-uncaught-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-uncaught",
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("gives what an HTTP callback throws to uncaughtException and goes on with the exchange", () => {
	const expected = nodeReferenceOutput([fixture]);
	expect(runToStdout(binaries.compiled)).toBe(expected);
	expect(runToStdout(binaries.compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
		expected,
	);
	expect(runToStdout(binaries.interpreted)).toBe(expected);
});

it.each([
	["request", "thrown in request"],
	["response finish", "thrown in finish"],
	["client response end", "thrown in end"],
])("ends the program with the error nobody handles from %s", (name, message) => {
	for (const binary of [binaries.compiled, binaries.interpreted]) {
		const { executable, args } = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(executable, args, {
			env: { ...process.env, HTTP_UNCAUGHT_CASE: name },
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(message);
	}
});
