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

const fixture = "tests/local/node-http-client-error-transport.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-error-transport-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-client-error-transport",
		mainFile: HOST_MAIN,
		outDir,
	});
});

it.each([
	["tls half close", "ends TLS writes and keeps reading until the peer ends"],
	[
		"queued write",
		"reports cancellation to the callback of a write still queued at close",
	],
	[
		"rejected data",
		"only delivers the rejected read to socket data listeners already registered",
	],
])("%s: %s as Node does", (selection) => {
	const env = { ...process.env, HTTP_CLIENT_ERROR_TRANSPORT_CASE: selection };
	const expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 5000,
	});
	expect(runToStdout(pair.compiled, { env, timeoutMs: 5000 })).toBe(expected);
	expect(runToStdout(pair.interpreted, { env, timeoutMs: 5000 })).toBe(expected);
});
