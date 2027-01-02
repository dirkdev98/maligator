import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

interface CodecResults {
	base64: Array<string | [number, string, string]>;
	utf8: Array<boolean>;
	decoded: Array<string>;
	typed: Array<string>;
	encoded: Array<Array<string>>;
	streamed: Array<Array<string>>;
	hex: Array<[string, string]>;
	mixed: Array<[string, string, number, string]>;
	broken: Array<string>;
}

let expected: CodecResults;
let actual: CodecResults;

beforeAll(() => {
	const fixture = "tests/local/buffer-codec-parity.mjs";
	expected = JSON.parse(nodeReferenceOutput([fixture])) as CodecResults;
	const outDir = mkdtempSync(path.join(tmpdir(), "mal-buffer-codec-"));
	try {
		const compiled = buildNativeBinary({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name: "buffer-codec-parity",
		});
		// The runtime selects a supported ISA even when the process requests an unavailable backend.
		const env = { SIMDUTF_FORCE_IMPLEMENTATION: "unavailable" };
		actual = JSON.parse(runToStdout(compiled, { env })) as CodecResults;
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("matches Node's forgiving Base64 output without writing past the limit", () => {
	expect(actual.base64).toEqual(expected.base64);
});

it("matches Node's UTF-8 validation across block boundaries and at end of input", () => {
	expect(actual.utf8).toEqual(expected.utf8);
});

it("matches Node's UTF-8 decoding of short Buffer windows", () => {
	expect(actual.decoded).toEqual(expected.decoded);
});

it("matches Node's Uint8Array Base64 alphabet and final-chunk rules", () => {
	expect(actual.typed).toEqual(expected.typed);
});

it("matches Node's Base64 round trips and slices for text of each storage", () => {
	expect(actual.encoded).toEqual(expected.encoded);
});

it("matches Node's StringDecoder Base64 output at each chunk boundary", () => {
	expect(actual.streamed).toEqual(expected.streamed);
});

it("writes the hex digits that Node writes for bytes of each length", () => {
	expect(actual.hex).toEqual(expected.hex);
});

it("encodes and decodes mixed text of each length as Node does, within the room it has", () => {
	expect(actual.mixed).toEqual(expected.mixed);
});

it("replaces a wrong byte at any place in mixed text as Node does", () => {
	expect(actual.broken).toEqual(expected.broken);
});
