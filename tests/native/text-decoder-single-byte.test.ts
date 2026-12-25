import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/text-decoder-single-byte.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-text-decoder-single-byte-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "text-decoder-single-byte",
		mainFile: HOST_MAIN,
		outDir,
	});
}, 600_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)(
	"TextDecoder single-byte encodings in %s code",
	(backend) => {
		it.each([
			["labels", "names the encoding of each label"],
			["bytes", "decodes every byte of each encoding"],
			["unsupported", "rejects a label outside the Encoding Standard"],
			["fatal", "throws in fatal mode for a byte without a code point"],
			["chunks", "decodes chunks in a TextDecoder and a TextDecoderStream"],
		])("%s: %s like Node", (scenario) => {
			const env = { ...process.env, TEXT_DECODER_CASE: scenario };
			const expected = nodeReferenceOutput([fixture], { env });
			expect(runToStdout(binaries[backend], { env: { ...env, ...STRESS_ENV } })).toBe(
				expected,
			);
		});
	},
);
