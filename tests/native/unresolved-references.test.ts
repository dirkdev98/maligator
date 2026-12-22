import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-unresolved-references-"));

const notDefined = (name: string) => `ReferenceError: ${name} is not defined`;
const uninitialized = "ReferenceError: Cannot access 'later' before initialization";

/**
 * What each case of the fixture logs, in order, and its result or the error it
 * throws. V8 resolves a strict assignment's global after the right side, so the
 * specification decides here.
 */
const CASES: ReadonlyArray<readonly [name: string, log: string, result: unknown]> = [
	["the right side creates the global", "rhs", notDefined("created1")],
	["the right side creates the global through a getter", "rhs", notDefined("created2")],
	[
		"the right side creates the global through a conversion",
		"rhs",
		notDefined("created3"),
	],
	["a default creates the global", "rhs", notDefined("created4")],
	["an iterator step creates the global", "rhs", notDefined("created5")],
	["a rest element creates the global", "rhs", notDefined("created6")],
	["a resumed generator finds the global created", "rhs", notDefined("created7")],
	["the right side deletes the global", "rhs", notDefined("deleted")],
	["the right side replaces the global", "rhs,rhs", "written"],
	["a missing global reads itself", "", notDefined("selfRead")],
	["a loop head resolves its target after the step", "rhs", "created"],
	["resolving a global runs no accessor", "rhs,set1", null],
	["an inherited global resolves", "rhs", true],
	["a script's bindings resolve", "rhs1,rhs2", [1, 2]],
	["a script's constant resolves", "rhs", "TypeError: Assignment to constant variable."],
	["a script's uninitialized binding resolves", "rhs", uninitialized],
	["eval creates the global on the right side", "rhs", notDefined("created8")],
	["eval deletes the global on the right side", "rhs", notDefined("deleted2")],
	["eval resolves a script's uninitialized binding", "rhs", uninitialized],
	["direct eval creates the global on the right side", "rhs", notDefined("created9")],
	["sloppy code creates the global", "rhs", 1],
];

describe("strict assignment to a global", () => {
	let products: Record<"native" | "portable", string>;

	beforeAll(() => {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/unresolved-references.js",
			name: "unresolved-references",
			entryGoal: "script",
			entryStrict: false,
			outDir,
			evalEnabled: true,
		});
		products = { native: compiled, portable: interpreted };
	});

	it.each(["native", "portable"] as const)(
		"evaluates each case as the specification orders it in the %s product",
		(product) => {
			const lines = runToStdout(products[product]).trim().split("\n");
			expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(CASES);
		},
	);
});
