import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-socket-end.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-socket-end-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-socket-end",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function expectNodeEvents(selection: string) {
	const env = { ...process.env, MAL_TEST_HTTP_SOCKET_END_CASE: selection };
	const node = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
	expect(runToStdout(binary, { env, timeoutMs: 30_000 })).toBe(node);
}

it("emits the server socket's 'end' when an idle keep-alive peer ends", () => {
	expectNodeEvents("idle");
});

it("emits the server socket's 'end' when the peer ends inside an unread body after the response", () => {
	expectNodeEvents("unfinished body");
});
