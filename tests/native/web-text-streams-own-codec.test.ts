import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/web-text-streams-own-codec.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-text-streams-own-codec-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const PATCHED = { MAL_PATCH_TEXT_CODECS: "1" };

describe("TextEncoderStream and TextDecoderStream codecs", () => {
	let unpatchedNode: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		// Node's text streams call the patched prototype members, unlike the spec's.
		unpatchedNode = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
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
			expect(runToStdout(binaries[variant]!, { env: PATCHED })).toBe(unpatchedNode);
		},
	);
});
