import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-client-auth.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-client-auth-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-client-auth",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function expectNodeOutput(selection: string) {
	const env = { ...process.env, MAL_TEST_HTTP_AUTH_CASE: selection };
	const node = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
	expect(runToStdout(binary, { env })).toBe(node);
}

it("sends the auth option as Basic Authorization over its UTF-8 bytes", () => {
	expectNodeOutput("option");
});

it("keeps an Authorization header the application set over the auth option", () => {
	expectNodeOutput("explicit");
});

it("sends a URL's decoded credentials as Basic Authorization unless auth overrides them", () => {
	expectNodeOutput("url");
});

it("leaves _header null until end() renders the head, then holds the head as sent", () => {
	expectNodeOutput("head");
});
