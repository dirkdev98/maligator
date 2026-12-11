import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-unread-body.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-unread-body-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-unread-body",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("parses an unread request body up to the highWaterMark and hears the peer's FIN, as Node does", () => {
	const oracle = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 30000,
	});
	expect(runToStdout(binary, { timeoutMs: 30000 })).toBe(oracle);
});
