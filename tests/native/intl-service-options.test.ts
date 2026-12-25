import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/intl-service-options.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-intl-service-options-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "intl-service-options",
		mainFile: HOST_MAIN,
		outDir,
	});
});

it.each([
	["formats ranges of numbers", "ranges"],
	["formats compact, named and other digits of numbers", "numbers"],
	["formats a BigInt of any size", "large"],
	["selects plurals of a notation", "plurals"],
	["orders words by the options and the locale's extensions", "collation"],
	["segments words with combining marks", "segments"],
	["writes the digits and symbols of a numbering system", "digits"],
	["supports every value it lists", "supported"],
])("%s as Node.js does", (_name, scenario) => {
	const env = { INTL_SCENARIO: scenario };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	expect(runToStdout(binary, { env })).toBe(expected);
	// The lists are long, and other scenarios format under GC stress.
	if (scenario !== "supported")
		expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
});
