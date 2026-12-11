import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-header-validation.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-header-validation-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-header-validation",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function expectNodeErrors(selection: string) {
	const env = { ...process.env, MAL_TEST_HTTP_HEADER_CASE: selection };
	const node = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
	expect(runToStdout(binary, { env })).toBe(node);
}

it("names an invalid header name in Node's ERR_INVALID_HTTP_TOKEN message", () => {
	expectNodeErrors("names");
});

it("names the header of an invalid or undefined value in Node's messages", () => {
	expectNodeErrors("values");
});

it("reports writeHead's invalid fields and status message as Node does", () => {
	expectNodeErrors("writeHead");
});

it("reports invalid request headers as Node's ClientRequest constructor does", () => {
	expectNodeErrors("request");
});
