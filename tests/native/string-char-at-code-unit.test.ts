import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-char-at-code-unit.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-char-at-code-unit-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("charCodeAt at zero on a charAt result", () => {
	let locked: string;
	let mutable: string;
	beforeAll(() => {
		locked = buildNativeBinary({
			fixture,
			outDir,
			name: "char-at-code-unit-locked",
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
			compiled: true,
		});
		mutable = buildNativeBinary({
			fixture,
			outDir,
			name: "char-at-code-unit-mutable",
			compiled: true,
		});
	});

	it.each([
		["reads the requested BMP unit", "bmp"],
		["reads the selected surrogate half", "surrogate"],
		["returns NaN past the end", "past-end"],
		["returns NaN for a negative index", "negative"],
		["truncates a fractional index", "fraction"],
		["uses zero for an undefined index", "undefined-index"],
		["converts the index once", "index-conversion"],
		["converts the receiver once", "receiver-conversion"],
		["throws TypeError for a null receiver", "null"],
		["throws TypeError for an undefined receiver", "undefined-receiver"],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, ...STRESS_ENV, MAL_TEST_CHAR_AT_CODE_UNIT: scenario };
		expect(runToStdout(locked, { env })).toBe(nodeReferenceOutput([fixture], { env }));
	});

	it.each([
		["uses the replacement charAt", "patch-char-at"],
		["uses the replacement charCodeAt", "patch-char-code-at"],
		["looks up charCodeAt after converting the index", "patch-during-conversion"],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, ...STRESS_ENV, MAL_TEST_CHAR_AT_CODE_UNIT: scenario };
		expect(runToStdout(mutable, { env })).toBe(nodeReferenceOutput([fixture], { env }));
	});
});
