import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-client-error-in-flight.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-in-flight-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-client-error-in-flight",
		mainFile: HOST_MAIN,
		outDir,
	});
});

it.each([
	["pipeline", "reports a pipelined error while the earlier response is pending"],
	[
		"default finished response",
		"closes after bytes already submitted by the earlier response",
	],
	[
		"default corked response",
		"closes without sending a second head after a corked write",
	],
	["same read", "reports a framing error in the read that emitted the request"],
	["later read", "reports a framing error while a partial response is on the wire"],
	["continue response", "lets a clientError listener finish the response in flight"],
	["eof after response", "reports a truncated body after a complete response"],
	["default eof after response", "writes a default 400 after a complete response"],
	[
		"default invalid body",
		"writes a 400 and closes a response whose head is still unsent",
	],
])("%s: %s as Node does", (selection) => {
	const env = { ...process.env, HTTP_CLIENT_ERROR_CASE: selection };
	const expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 5000,
	});
	expect(runToStdout(pair.compiled, { env, timeoutMs: 5000 })).toBe(expected);
	expect(runToStdout(pair.interpreted, { env, timeoutMs: 5000 })).toBe(expected);
});
