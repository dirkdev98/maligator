import { parse } from "meriyah";
import type { ESTree } from "meriyah";
import { describe, expect, test } from "vitest";
import { findCells } from "../../src/compiler/captured-bindings.ts";
import type { LateFunctions } from "../../src/compiler/captured-bindings.ts";

/**
 * A closure takes the value of a name when it is made, unless something can write to that
 * name afterwards. Only then do the two share a cell in the heap.
 */

/** The names in `source` that need a cell, one for each scope that has them. */
function cellsOf(source: string, sourceType: "module" | "commonjs" = "module") {
	const cells = new Map<object, ReadonlyMap<string, number>>();
	findCells(statementsOf(source, sourceType), cells, new WeakMap());
	return [...new Set(cells.values())].flatMap((names) => [...names.keys()]).sort();
}

type Case = readonly [name: string, source: string];

const statementsOf = (source: string, sourceType: "module" | "commonjs") =>
	parse(source, { ranges: true, sourceType, next: true }).body as Array<ESTree.Statement>;

describe("a name that keeps its value once a closure can use it needs no cell", () => {
	test.each<Case>([
		["a parameter", "function f(a) { return () => a }"],
		["a write before the closure", "let a = 1; a = 2; use(() => a)"],
		["a write in each branch before it", "let a; if (x) a = 1; else a = 2; use(() => a)"],
		["a loop that ends before it", "let a = 0; while (x) a++; use(() => a)"],
		["a variable of each round", "while (x) { let a = 1; a++; use(() => a) }"],
		["the counter, read in the body", "for (let a = 0; a < 3; a++) use(() => a)"],
		["the element of each round", "for (const a of [1]) use(() => a)"],
		["what a loop walks, which finds no value", "for (const a of use(() => a)) ;"],
		["a pattern", "const { a, b: [c = 1] } = x; use(() => a + c)"],
		["functions that use each other", "function a() { b() } function b() { a() }"],
		["a function in a constant", "const a = () => a()"],
		["a class that uses its name in a method", "class A { m() { return A } }"],
		["a class that uses its name in a static field", "class A { static a = () => A }"],
		["a function that only the block uses", "{ function a() { a() } a() }"],
		["an inner variable of the same name", "let a = 1; use(() => a); { let a = 2; a++ }"],
		[
			"the receiver of a derived class after super",
			"class A extends B { constructor() { super(); use(() => this) } }",
		],
	])("%s", (_name, source) => {
		expect(cellsOf(source)).toEqual([]);
	});
});

describe("a name that something writes to while a closure can use it needs one", () => {
	test.each<Case>([
		["a write after the closure", "let a = 1; use(() => a); a = 2"],
		["a write in a closure", "let a = 1; use(() => a++)"],
		["a write in a closure further in", "let a = 1; use(() => () => { a = 2 })"],
		["a closure made before the declaration", "use(() => a); const a = 1"],
		["a hoisted function that uses a later constant", "function f() { a } const a = 1"],
		["a loop that writes to it again", "let a; while (x) { a = 1; use(() => a) }"],
		["a write in the next round", "let a = 0; while (x) { a++; use(() => a) }"],
		["a counter that the body changes", "for (let a = 0; a < 3;) { use(() => a); a++ }"],
		[
			"a condition that writes after the update made a closure",
			"for (let a = 0; a++ < 3; use(() => a)) ;",
		],
		["a loop variable from outside", "let a; for (a of [1]) use(() => a)"],
		["a pattern whose default writes", "let a = 1; const [b = (a = 2)] = use(() => a)"],
		[
			"a pattern whose default makes a closure over a later name",
			"const { b = use(() => a), a } = x",
		],
		[
			"a nested pattern that is given its value ahead of its defaults",
			"let a = 1; const [[b = a++] = use(() => a)] = []",
		],
		[
			"a clause that can run without the declaration",
			"switch (x) { case 1: let a = 1; break; default: use(() => a) }",
		],
		[
			"a clause whose test runs ahead of the one before it",
			"let a; switch (x) { default: a = 1; case use(() => a): }",
		],
		[
			"a static field that writes to what a later method uses",
			"let a = 1; class A { static b = (a = 2); m() { return a } }",
		],
		["a field that each instance reads", "let a = 1; class A { b = a } a = 2"],
		["a key that uses the class", "class a { [use(() => a)]() {} }"],
	])("%s", (_name, source) => {
		expect(cellsOf(source)).toEqual(["a"]);
	});

	test("the receiver of a derived class, which has none before super", () => {
		const source =
			"class A extends B { constructor() { const a = () => this; super(); a() } }";
		expect(cellsOf(source)).toEqual(["this"]);
	});

	test("a function in a block, which sloppy code also gives to the function around it", () => {
		const source = "function f() { { function a() {} } return () => a }";
		expect(cellsOf(source, "commonjs")).toEqual(["a"]);
	});

	test("a name further out that strict code finds past a function in a block", () => {
		const source =
			"let a = 1; function f() { { function a() {} } return () => a } f(); a = 2";
		const cells = new Map<object, ReadonlyMap<string, number>>();
		const body = statementsOf(source, "module");
		findCells(body, cells, new WeakMap());
		expect([...cells.get(body)!.keys()]).toEqual(["a"]);
	});
});

/** The functions of `f` in `source`, each with the statement that it is made ahead of. */
function madeAheadOf(source: string, sourceType: "module" | "commonjs" = "module") {
	const late: LateFunctions = new WeakMap();
	const statements = statementsOf(source, sourceType);
	findCells(statements, new Map(), late);
	const { body } = statements[0] as ESTree.FunctionDeclaration;
	return Object.fromEntries(
		[...late.get(body!.body)!].flatMap(([statement, names]) =>
			[...names].map((name) => [
				name,
				statement ? source.slice(statement.start, statement.end) : "start",
			]),
		),
	);
}

describe("a declared function is made ahead of the first statement that can get at it", () => {
	type Declared = readonly [name: string, body: string, made: Record<string, string>];
	test.each<Declared>([
		["that calls it", "x(); a(); function a() {}", { a: "a();" }],
		[
			"that uses it in a closure",
			"x(); y(() => a); function a() {}",
			{ a: "y(() => a);" },
		],
		["that assigns to it", "x(); a = 1; function a() {}", { a: "a = 1;" }],
		[
			"that gets at another one which uses it",
			"x(); b(); y(a); function a() {} function b() { c() } function c() { a() }",
			{ a: "b();", b: "b();", c: "b();" },
		],
		["that gets at it from a block", "x(); { y(a) } function a() {}", { a: "{ y(a) }" }],
		[
			"unless a name in a block hides it",
			"{ let a; y(a) } a(); function a() {}",
			{ a: "a();" },
		],
		["and never if none can", "x(); function a() { a() }", {}],
	])("%s", (_name, body, made) => {
		expect(madeAheadOf(`function f(x, y) { ${body} }`)).toEqual(made);
	});

	test("but at the start in place of a parameter, which `arguments` shares", () => {
		const source = "function f(a) { x(arguments[0]); a(); function a() {} }";
		expect(madeAheadOf(source, "commonjs")).toEqual({ a: "start" });
	});

	test("or ahead of a block whose own function takes its place in sloppy code", () => {
		const source = "function f() { { function a() {} } a(); function a() {} }";
		expect(madeAheadOf(source, "commonjs")).toEqual({ a: "{ function a() {} }" });
	});
});
