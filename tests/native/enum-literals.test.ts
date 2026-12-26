import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-enum-literals-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** Where a program can tell the function that fills an enum from an object literal. */
describe("an enum stays the function that it is", () => {
	it.each([
		["while Object.prototype can have setters", "mutable", "enum-setters"],
		["for direct eval that writes to it", "locked", "enum-eval"],
	] as const)("%s", (_, primordials, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name,
			outDir,
			config: preparedNativeEvalConfig({ realms: false, primordials }),
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	});
});
