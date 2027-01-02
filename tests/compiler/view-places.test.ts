import { expect, test } from "vitest";
import { TypedArrayKind } from "../../src/compiler/abi.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { analyzeProgram } from "./program.ts";

/**
 * The kinds of typed array that the module of `source` expects in the places `read` uses, in
 * a program with the modules of `others`.
 */
function expected(
	source: string,
	others: Readonly<Record<string, string>> = {},
): Array<number> {
	const id = "main.js";
	const modules = analyzeProgram(new Map([[id, source], ...Object.entries(others)]), id);
	const outlines = new Map([...modules].map(([name, { outline }]) => [name, outline]));
	const outline = outlines.get(id)!;
	const program = solveProgram(id, outlines, resolveSpecifier);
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
		"a variable that the functions of a closure share",
		`export function run(size) {
			let from = new Uint8Array(size)
			return [
				function grow() { from = new Uint8Array(from.length * 2) },
				function read(index) { return from[index] },
			]
		}`,
	],
	[
		"a `new` of a function that returns one",
		`function read(from, index) { return from[index] }
		function Bytes(size) { return new Uint8Array(size) }
		export function run(index) { return read(new Bytes(4), index) }`,
	],
	[
		"either of two functions",
		`function read(from, index) { return from[index] }
		const make = { short: (size) => new Uint8Array(size), long: (size) => new Uint8Array(size * 2) }
		export function run(index, long) {
			return read((long ? make.long : make.short)(4), index)
		}`,
	],
	[
		"a field",
		`export class Reader {
			constructor(size) { this.from = new Uint8Array(size) }
			read(index) { return this.from[index] }
		}`,
	],
	[
		"a field that it reads just the length of",
		`export class Reader {
			constructor(size) { this.from = new Uint8Array(size) }
			read(used) { return this.from.length - used }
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
	"Buffer.from(text)",
	"Buffer.concat([text, text])",
	"new TextEncoder().encode(text)",
	"textEncoder.encode(text)",
	"Uint8Array.fromBase64(text)",
	"hash.digest()",
	"node.readFileSync(text)",
	"node.randomBytes(8)",
])("the name of what makes bytes tells that `%s` gives them", (made) => {
	expect(
		expected(`
			const textEncoder = new TextEncoder()
			function read(from, index) { return from[index] }
			export function run(text, hash, node, index) { return read(${made}, index) }
		`),
	).toEqual([TypedArrayKind.uint8]);
});

test.each([
	"Array.from(text)",
	"text.concat(text)",
	'hash.digest("hex")',
	'node.readFileSync(text, "utf8")',
	"text.encode(text)",
])("`%s` may give anything", (made) => {
	expect(
		expected(`
			function read(from, index) { return from[index] }
			export function run(text, hash, node, index) { return read(${made}, index) }
		`),
	).toEqual([]);
});

test.each([
	["a numeric reader", "this.from.readUInt32BE(offset)"],
	["a text reader", 'this.from.toString("utf8", 0, offset)'],
])("%s takes a Buffer byte view from a field", (_reader, expression) => {
	expect(
		expected(`
			export class Reader {
				constructor(size) { this.from = Buffer.alloc(size) }
				read(offset) { return ${expression} }
			}
		`),
	).toEqual([TypedArrayKind.uint8]);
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

test("functions that return different kinds of typed array leave their call without one", () => {
	expect(
		expected(`
			function read(from, index) { return from[index] }
			const make = { bytes: (size) => new Uint8Array(size), words: (size) => new Uint16Array(size) }
			export function run(index, wide) {
				return read((wide ? make.words : make.bytes)(4), index)
			}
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

/** A module that reads the elements of a field, next to one that fills it. */
const reader = (setup: string) => `import "./other.js"
	${setup}
	export function read(holder, index) { return holder.from[index] }`;

test.each<[string, string, string]>([
	[
		"a property that another module puts it in",
		reader(""),
		"export function fill(holder) { holder.from = new Uint8Array(4) }",
	],
	[
		"a function of another module",
		`import { make } from "./other.js"
		export function read(size, index) { const from = make(size); return from[index] }`,
		"export function make(size) { return new Uint8Array(size) }",
	],
	[
		"an argument that a function of another module made",
		`import { make } from "./other.js"
		function read(from, index) { return from[index] }
		export function run(index) { return read(make(4), index) }`,
		"export function make(size) { return new Uint8Array(size) }",
	],
	[
		"a constructor that another module has in a property",
		reader(`import { kinds } from "./other.js"
			export function run(holder) { holder.from = new kinds.Bytes(4) }`),
		"export const kinds = {}; kinds.Bytes = Uint8Array",
	],
	[
		"a constructor that another module chooses",
		reader(`import { kinds } from "./other.js"
			export function run(holder) { holder.from = new kinds.Bytes(4) }`),
		`export const kinds = {}
		kinds.Bytes = typeof Uint8Array === "undefined" ? Array : Uint8Array`,
	],
])(
	"a function expects the typed array that comes through %s",
	(_place, source, other) => {
		expect(expected(source, { "other.js": other })).toEqual([TypedArrayKind.uint8]);
	},
);

test("a property that two modules put different kinds in is expected to hold neither", () => {
	expect(
		expected(reader(`import "./second.js"`), {
			"other.js": "export function fill(holder) { holder.from = new Uint8Array(4) }",
			"second.js": "export function fill(holder) { holder.from = new Uint16Array(4) }",
		}),
	).toEqual([]);
});

test("what its own module puts in a property counts over what another one does", () => {
	expect(
		expected(
			reader("export function fill(holder) { holder.from = new Uint16Array(4) }"),
			{ "other.js": "export function fill(holder) { holder.from = new Uint8Array(4) }" },
		),
	).toEqual([TypedArrayKind.uint16]);
});
