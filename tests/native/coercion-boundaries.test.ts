import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OrderedCase } from "../helpers/ordered-cases.ts";
import { nodeOrderedCases, orderedCaseRuns } from "../helpers/ordered-cases.ts";

const fixture = "tests/local/coercion-boundaries.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-coercion-boundaries-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** What each case logs, in order, and its result, as the specification orders it. */
const CASES: ReadonlyArray<OrderedCase> = [
	["map keeps a hole that spread fills", "", "false true true"],
	["map and spread keep an explicit undefined", "", "true true true"],
	["map reads an inherited element through a hole", "", ["true true true", "inherited"]],
	["a mapped inherited element becomes an own element", "", [true, "inherited"]],
	["sort skips holes and restores them at the end", "", [1, 3, false]],
	[
		"sort asks whether an element exists",
		"get length,has 0,has 1,get 1,set 0,delete 1",
		null,
	],
	[
		"toSorted reads holes without asking whether they exist",
		"get length,get 0,get 1",
		["a", null],
	],
	["toReversed, toSpliced and with read holes as undefined", "", [true, true, true]],
	["every numeric argument converts once and lets its throw escape", "", []],
	["an array length converts twice", "convert,convert", [1]],
	[
		"mixing BigInt and Number throws after both operands convert",
		"left,right",
		"TypeError",
	],
	["a throwing left operand leaves the right one unconverted", "left", "escaped"],
	[
		"operators pass their own hint",
		"default,number,string,number,default,default",
		[2, 1, "1", true, true, true],
	],
	[
		"a collection key drops the sign of zero that an element keeps",
		"",
		[true, true, true, true],
	],
	["a Set loop visits what it adds and skips what it deletes", "1,3,4", null],
	["a finished Map iterator stays finished", "", [false, true, true]],
	["an array iterator follows the array's length", "1,2,5", null],
	[
		"a lone surrogate stays a code unit until its other half joins it",
		"",
		[true, 3, true, false, true, true, false, 2],
	],
	["a lone surrogate cannot be encoded as a URI", "", "URIError"],
	[
		"a sticky expression continues at lastIndex and resets on a miss",
		"",
		[true, 1, true, 2, false, 0, true, 1],
	],
	[
		"an expression converts lastIndex once per match and rewrites it on a miss",
		"convert,convert",
		[1, null, 0],
	],
	["an expression copies an undefined source and flags as empty", "", ["(?:)", ""]],
	[
		"an expression without flags converts lastIndex and leaves it alone",
		"convert",
		[0, true],
	],
	["detaching while a value converts drops a typed array store", "convert", [0, false]],
	["detaching while a value converts fails a typed array fill", "convert", "TypeError"],
	["detaching while a value converts fails typed array with", "convert", "RangeError"],
	["detaching while a value converts fails a DataView write", "convert", "TypeError"],
	["detaching while a value converts fails an atomic store", "convert", "TypeError"],
	[
		"detaching while an index converts makes typed array slice fail",
		"convert",
		"TypeError",
	],
	[
		"shrinking while a value converts drops the store past the end",
		"convert",
		[0, 0, 0, 0],
	],
	[
		"growing while a value converts fills the length from before",
		"convert",
		[7, 7, 0, 0],
	],
	[
		"shrinking a fixed-length view out of bounds empties it until it fits again",
		"",
		[0, 0, null, 2, 2, 0],
	],
	[
		"shrinking while an index converts keeps the part that is left",
		"convert",
		[9, 9, 0, 0],
	],
	[
		"a shared buffer grows under a tracking view and never shrinks",
		"convert,RangeError",
		[0, 0, 0, 5],
	],
	[
		"an atomic operation on a shared view uses its length from before",
		"convert",
		"RangeError",
	],
	["DataView rejects its offset before the length converts", "offset", "RangeError"],
	["DataView finds a detached buffer before the length converts", "convert", "TypeError"],
	[
		"DataView judges its length by the size from before it converted",
		"convert",
		"RangeError",
	],
	[
		"DataView finds a buffer that shrank while the length converted",
		"convert",
		"RangeError",
	],
	["DataView accepts a length that still fits", "convert", 4],
	[
		"a typed array over a buffer converts both numbers before the detached check",
		"convert,length",
		"TypeError",
	],
	[
		"a typed array keeps the only reference to its source's next method",
		"0,1,2,3",
		[0, 1, 2, 3],
	],
	[
		"a typed array reads its prototype before it reads a buffer's bounds",
		"prototype,offset,convert",
		true,
	],
	[
		"a typed array reads its prototype before it steps an iterable",
		"prototype,get iterator,length",
		true,
	],
	["a typed array converts a length before it reads its prototype", "prototype", true],
	["an error reads its prototype before its message", "prototype,message,cause", true],
	[
		"an aggregate error reads its prototype before its message and errors",
		"prototype,message,errors",
		true,
	],
	[
		"an expression reads its prototype before its pattern and flags",
		"prototype,pattern,flags",
		true,
	],
	["a string converts before it reads its prototype", "value,prototype", true],
	[
		"a buffer converts its length before it reads its prototype",
		"convert,prototype",
		true,
	],
	["every other constructor reads its prototype once", "", []],
	[
		"push and unshift reach a proxy on the prototype chain",
		"set 1,set 2",
		["c", "a", "b", 3],
	],
	["fill and reverse write to own elements without the prototype chain", "", ["b", "z"]],
	[
		"push onto an object that inherits from a String wrapper hits its element",
		"",
		"TypeError",
	],
	[
		"push onto an object that inherits from a typed array drops an invalid index",
		"",
		[4, false],
	],
	["shift on a typed array cannot delete its last element", "2 3 4 4", "TypeError"],
	["splice deletes its tail from the end", "3,2", { "0": 2, "1": 3, length: 2 }],
	["at reads an index past 32 bits", "", "last"],
	["Array.from rejects a length no array can have", "", "RangeError"],
	[
		"Array.from passes the whole length to another constructor",
		"9007199254740991",
		"RangeError",
	],
	[
		"a species result that is a typed array receives converted elements",
		"",
		["1 2 3", "1 2 3", "1 2 3"],
	],
	["a species result that is too small rejects an element", "", "TypeError"],
	[
		"a species result with a read-only length rejects an element past it",
		"0",
		"TypeError",
	],
	["an ordinary species result receives own elements", "", [2]],
	["a class field on a typed array converts and stores its element", "", 7],
	["a class field cannot add an element to a typed array", "", "TypeError"],
	["a class field cannot replace a character of a String wrapper", "", "TypeError"],
	["a class field cannot redefine an array's length", "", "TypeError"],
	["a class field on an array adds an ordinary element", "", ["a", "b", "c"]],
];

/** V8 allocates a typed array after it has read an iterable or array-like source. */
const V8_DIFFERS = new Set([
	"a typed array reads its prototype before it steps an iterable",
]);

describe("values converted, stored and viewed", () => {
	let runs: Map<string, Map<string, OrderedCase>>;
	beforeAll(() => {
		runs = orderedCaseRuns({
			fixture,
			name: "coercion-boundaries",
			outDir,
			cases: CASES,
		});
	}, 600_000);

	it.each(CASES)("%s", (...expected) => {
		for (const [run, observed] of runs)
			expect(observed.get(expected[0]), run).toEqual(expected);
	});

	it("expects what Node does wherever V8 follows the specification", () => {
		const node = nodeOrderedCases(fixture, CASES);
		for (const expected of CASES)
			if (!V8_DIFFERS.has(expected[0])) expect(node.get(expected[0])).toEqual(expected);
	});
});
