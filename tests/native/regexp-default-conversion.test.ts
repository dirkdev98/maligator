import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/regexp-default-conversion.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-default-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function nodeScriptOutput(strict: boolean): unknown {
	const source = (strict ? '"use strict";' : "") + readFileSync(fixture, "utf8");
	return JSON.parse(
		nodeReferenceOutput([
			"--input-type=commonjs",
			"-e",
			'require("node:vm").runInThisContext(process.argv[1])',
			source,
		]),
	);
}

describe.each([
	["sloppy", false],
	["strict", true],
] as const)("a RegExp literal in a destructuring default of a %s Script", (_, strict) => {
	let products: Record<"native" | "portable", string>;

	beforeAll(() => {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: `regexp-default-${strict ? "strict" : "sloppy"}`,
			entryGoal: "script",
			entryStrict: strict,
			outDir,
		});
		products = { native: compiled, portable: interpreted };
	});

	it("converts between two steps of the generator, which closes once", () => {
		expect(nodeScriptOutput(strict)).toEqual({
			strict,
			converted: { log: ["first", "number", "second", "finally"], outcome: [7, 2] },
			thrown: { log: ["first", "number", "finally"], outcome: "RangeError: convert" },
		});
	});

	it.each([
		["native", {}],
		["native", STRESS_ENV],
		["portable", {}],
		["portable", STRESS_ENV],
	] as const)("matches Node in the %s product with %o", (product, env) => {
		expect(JSON.parse(runToStdout(products[product], { env }))).toEqual(
			nodeScriptOutput(strict),
		);
	});
});
