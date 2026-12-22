import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-ordered-references-"));

/**
 * What each case of the fixture logs, in order, and its result or the name of the
 * error it throws. V8 converts some keys twice, so the specification decides here.
 */
const CASES: ReadonlyArray<readonly [name: string, log: string, result: unknown]> = [
	["let loop captures", "", "0,1,2"],
	["var loop captures", "", "3,3,3"],
	["falsy getter", "key,get,rhs,set7", null],
	["truthy getter", "key,get", null],
	["throwing getter", "key,get", "RangeError"],
	["&&= converts its key once", "convert", 7],
	["||= converts its key once", "convert", 7],
	["??= converts its key once", "convert", 7],
	["short circuit converts its key once", "convert", 1],
	["super ||= converts its key once", "convert", [7, true]],
	["plain assignment converts its key after the right side", "rhs,convert", null],
	["nullish object fails before its key converts", "", "TypeError"],
	["null super base fails before its key converts", "", "TypeError"],
	["typeof of an absent name", "", "undefined"],
	["typeof of an uninitialized binding", "", "ReferenceError"],
	["typeof of a captured uninitialized binding", "", "ReferenceError"],
	["parameter initializer reads the parameter", "default", "own"],
	["parameter initializer reads its own parameter", "", "ReferenceError"],
	["parameter initializer reads past the body", "", "outer body"],
	["destructuring default runs between steps", "step1,default1,step2,default2", [1, 2]],
	["a destructuring default is read before the next step changes it", "", [1, 2, 3]],
	["a destructuring default is read before the iterator closes", "", ["before", "after"]],
	[
		"a destructuring default converts a RegExp literal before the next step",
		"next,convert,next,return",
		[7, 1],
	],
	[
		"a destructuring default whose conversion throws stops the steps",
		"next,convert,return",
		"RangeError",
	],
	[
		"a destructuring default converts through Symbol.toPrimitive between two yields",
		"first,number,second,finally",
		[7, 2],
	],
	[
		"a throwing Symbol.toPrimitive in a destructuring default ends the generator",
		"first,number,finally",
		"RangeError",
	],
	[
		"a destructuring default that throws stops the steps",
		"next,return",
		"ReferenceError",
	],
	[
		"an earlier closure sees each destructured name once it is bound",
		"next ReferenceError ReferenceError,next 1 ReferenceError,return 1 1",
		null,
	],
	[
		"a hoisted function sees each destructured name once it is bound",
		"next ReferenceError ReferenceError,next 1 ReferenceError,return 1 1",
		null,
	],
	["an initializer's own generator reads the names bound so far", "", [1, 2, 3, 4, 5, 6]],
	["a later closure in a loop keeps the names of its own iteration", ",,0,0", [0, 1]],
	[
		"a function sees each name of a top level pattern once it is bound",
		"",
		"next undefined undefined,next 1 undefined,return 1 1",
	],
	["destructuring default is skipped for a value", "", null],
	["assigning an uninitialized const", "rhs", "ReferenceError"],
	["destructuring into an uninitialized const", "", "ReferenceError"],
	["destructuring into a captured uninitialized const", "", "ReferenceError"],
	["looping over an uninitialized const", "", "ReferenceError"],
	["destructuring into an initialized const", "", "TypeError"],
	["for (var) assigns the catch parameter", "looped", null],
	["identifier targets name functions", "", ["a", "b", "c", "d"]],
	["parenthesized targets name nothing", "", ["", "", "", ""]],
	["a parenthesized target keeps the property name of its value", "", "x"],
	["a parenthesized function takes its name", "", "a"],
	[
		"class fields name functions",
		"",
		["#hidden", "#shared", "plain", "computed", "[symbol]"],
	],
	[
		"a class under a computed key has its name while its static elements run",
		"",
		["computed", "own", "computed own"],
	],
	[
		"delete super with an uninitialized this",
		"ReferenceError,super,key",
		"ReferenceError",
	],
	["eval rejects an invalid declaration in dead code before it runs", "", "SyntaxError"],
	["eval runs a valid declaration in dead code", "ran", null],
	["Function rejects an invalid declaration before it runs", "", "SyntaxError"],
];

describe("ordered references", () => {
	let products: Record<"native" | "portable", string>;

	beforeAll(() => {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/ordered-references.js",
			name: "ordered-references",
			entryGoal: "script",
			entryStrict: false,
			outDir,
			evalEnabled: true,
		});
		products = { native: compiled, portable: interpreted };
	});

	it.each([
		["native", {}],
		["native", STRESS_ENV],
		["portable", {}],
		["portable", STRESS_ENV],
	] as const)(
		"evaluates each case as the specification orders it in the %s product with %o",
		(product, env) => {
			const lines = runToStdout(products[product], { env }).trim().split("\n");
			expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(CASES);
		},
	);
});
