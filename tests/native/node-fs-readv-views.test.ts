import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-fs-readv-views.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-fs-readv-views-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-fs-readv-views",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function expectNodeOutput(selection: string) {
	const env = { ...process.env, MAL_TEST_FS_READV_CASE: selection };
	const node = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
	expect(runToStdout(binary, { env })).toBe(node);
}

it("fills the views fs.readv was given, not ones swapped into the array before it completes", () => {
	expectNodeOutput("callback");
});

it("fills the views FileHandle.readv was given, not ones swapped into the array before it completes", () => {
	expectNodeOutput("fileHandle");
});

// Node 26 has no immutable ArrayBuffer to swap in.
it("leaves an immutable view swapped into fs.readv's array before it completes unwritten", () => {
	const env = { ...process.env, MAL_TEST_FS_READV_CASE: "immutable" };
	expect(runToStdout(binary, { env })).toBe(
		'8 true "abc" "defgh" "---" "\\u0000\\u0000\\u0000\\u0000\\u0000"\n',
	);
});

it("reads into SharedArrayBuffer views with readvSync", () => {
	expectNodeOutput("sharedSync");
});
