import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-client-error-input.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-client-error-input-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-client-error-input",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function expectNodeEvents(selection: string) {
	const env = { ...process.env, MAL_TEST_HTTP_CLIENT_ERROR_INPUT_CASE: selection };
	const node = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
	expect(runToStdout(binary, { env, timeoutMs: 30_000 })).toBe(node);
}

it("reports each chunk after a parse error as another clientError and as socket data", () => {
	expectNodeEvents("kept");
});

it("keeps parsing on a clientError socket the listener answered and ended", () => {
	expectNodeEvents("answered");
});
