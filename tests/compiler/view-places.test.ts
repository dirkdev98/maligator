import { expect, test } from "vitest";
import { TypedArrayKind } from "../../src/compiler/abi.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { analyzeProgram } from "./program.ts";

/** The kinds of typed array that the module of `source` expects in the places `read` uses. */
function expected(source: string): Array<number> {
	const id = "main.js";
	const { outline } = analyzeProgram(new Map([[id, source]]), id).get(id)!;
	const program = solveProgram(id, new Map([[id, outline]]), () => undefined);
	const reader = outline.families.find(
		({ name, entry }) => entry === undefined && /\bread>?$/.test(name),
	)!;
	const { inputs } = familyInputs(outline, reader, false, programScope(program))!;
	return (inputs.views ?? []).map(([, kind]) => kind);
}

test.each([
	[
		"an argument",
		`function read(from, index) { return from[index] }
		export function run(index) { return read(new Uint8Array(4), index) }`,
	],
	[
		"an argument that is passed on",
		`function read(from, index) { return from[index] }
		function pass(from, index) { return read(from, index) }
		export function run(index) { return pass(new Uint8Array(4), index) }`,
	],
	[
		"the result of another function",
		`function read(from, index) { return from[index] }
		function make(size) { return new Uint8Array(size) }
		export function run(index) { return read(make(4), index) }`,
	],
	[
		"a part of another array",
		`function read(from, index) { return from[index] }
		export function run(index) { return read(new Uint8Array(4).subarray(1), index) }`,
	],
	[
		"a captured variable",
		`export function run(size) {
			const from = new Uint8Array(size)
			return function read(index) { return from[index] }
		}`,
	],
	[
		"a variable of the module",
		`let from
		export function run(size) { from = new Uint8Array(size) }
		export function read(index) { return from[index] }`,
	],
	[
		"a field",
		`export class Reader {
			constructor(size) { this.from = new Uint8Array(size) }
			read(index) { return this.from[index] }
		}`,
	],
	[
		"a property of a literal",
		`export function run(size) { return { from: new Uint8Array(size) } }
		export function read(holder, index) { return holder.from[index] }`,
	],
])("a function expects the typed array that comes through %s", (_place, source) => {
	expect(expected(source)).toEqual([TypedArrayKind.uint8]);
});

test.each([
	["another kind of typed array", "new Uint16Array(4)"],
	["an Array", "[1, 2]"],
])("a parameter that also gets %s is expected to be neither", (_other, other) => {
	expect(
		expected(`
			function read(from, index) { return from[index] }
			export function run(index) { return read(new Uint8Array(4), index) + read(${other}, index) }
		`),
	).toEqual([]);
});

test("a value that nothing is known of leaves the expected kind of a parameter", () => {
	expect(
		expected(`
			function read(from, index) { return from[index] }
			export function run(index, other) {
				return read(new Uint8Array(4), index) + read(other, index)
			}
		`),
	).toEqual([TypedArrayKind.uint8]);
});
