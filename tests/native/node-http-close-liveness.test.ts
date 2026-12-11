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

const fixture = "tests/local/node-http-close-liveness.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-close-liveness-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-close-liveness",
		mainFile: HOST_MAIN,
		outDir,
	});
});

it.each([
	["paused request", "keeps the process alive for a paused request body"],
	["unread response", "closes an ended response even if the client has not read it"],
	["end before close", "delivers a response submitted immediately before server.close"],
])("%s: %s as Node does", (selection) => {
	const env = { ...process.env, HTTP_CLOSE_CASE: selection };
	const expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 5000,
	});
	expect(runToStdout(pair.compiled, { env, timeoutMs: 5000 })).toBe(expected);
	expect(runToStdout(pair.interpreted, { env, timeoutMs: 5000 })).toBe(expected);
});
