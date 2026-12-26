import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/web-text-streams-own-codec.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-text-streams-own-codec-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const PATCHED = { MAL_PATCH_TEXT_CODECS: "1" };

describe("TextEncoderStream and TextDecoderStream codecs", () => {
	let unpatchedNode: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		// Node's text streams call the patched prototype members, unlike the spec's.
		unpatchedNode = nodeReferenceOutput([fixture]);
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `web-text-streams-own-codec-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])(
		"ignore patched TextEncoder and TextDecoder prototypes when %s",
		(variant) => {
			const output = runToStdout(binaries[variant]!, { env: PATCHED });
			const lines = output.trimEnd().split("\n");
			const installed = lines.pop();
			if (!installed?.startsWith("installed "))
				throw new Error("Missing installed codec replacements");
			const members = JSON.parse(installed.slice("installed ".length)) as Array<string>;
			expect(members.sort()).toEqual([
				"TextDecoder.decode",
				"TextDecoder.encoding",
				"TextDecoder.fatal",
				"TextDecoder.ignoreBOM",
				"TextEncoder.encode",
				"TextEncoder.encodeInto",
			]);
			expect(`${lines.join("\n")}\n`).toBe(unpatchedNode);
		},
	);
});
