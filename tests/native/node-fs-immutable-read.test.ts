import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-node-fs-immutable-read-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture: "tests/local/node-fs-immutable-read.mjs",
		name: "node-fs-immutable-read",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const rejectedBuffer = (label: string) =>
	`${label}: TypeError ERR_INVALID_ARG_VALUE The argument 'buffer' is immutable and cannot be written. Received Uint8Array(4) [ 0, 0, 0, 0 ]`;
const rejectedVectors = (label: string) =>
	`${label}: TypeError ERR_INVALID_ARG_VALUE The argument 'buffers' holds an immutable buffer and cannot be written. Received [ <Buffer 00 00>, Uint8Array(4) [ 0, 0, 0, 0 ] ]`;

// Node 26 has no check of its own: it writes into an immutable buffer.
it("rejects fs reads into an immutable ArrayBuffer before reading", () => {
	expect(runToStdout(binary).trimEnd().split("\n")).toEqual([
		rejectedBuffer("readSync"),
		rejectedBuffer("readSync options"),
		rejectedBuffer("fs.read"),
		rejectedBuffer("fs.read options"),
		rejectedBuffer("FileHandle.read"),
		rejectedVectors("readvSync"),
		rejectedVectors("fs.readv"),
		rejectedVectors("FileHandle.readv"),
		"readSync of no bytes: read 0",
		"readvSync into an empty immutable view: read 1",
		"target bytes: 0,0,0,0",
		"next sequential read: bcd",
	]);
});
