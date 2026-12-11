import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-client-raw-headers.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-client-raw-headers-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-client-raw-headers",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("renders a raw header list in the ClientRequest constructor, as Node does", () => {
	const oracle = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 30000,
	});
	expect(runToStdout(binary, { timeoutMs: 30000 })).toBe(oracle);
});
