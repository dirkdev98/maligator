import { expect, test } from "vitest";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { loweredByCandidate, MODULE, parsed, SLOPPY } from "./frontend-testing.ts";

test.for([
	["for ((item) of rows) {}", "WriteBinding -1=item @6"],
	["for ((receiver().value) of rows) continue;", 'SetNamed "value" @6'],
] as const)(
	"a parenthesized loop target has an inner store position in %s",
	([source, store]) => {
		const { program, names } = parsed(source, SLOPPY);
		expect(printHir(program.body, names)).toContain(store);
	},
);

test("a destructuring step reads at the binding inside parentheses", () => {
	const source = "function fill(value, rows) { [(value)] = rows; }";
	const {
		functions: [written],
		names,
	} = parsed(source);
	expect(printHir(written!.body, names)).toContain("PatternElement @31");
});

test("a defaulted destructuring target stores at its opening parenthesis", () => {
	const source = "function fill(value, rows) { [(value) = 1] = rows; }";
	const {
		functions: [written],
		names,
	} = parsed(source);
	expect(printHir(written!.body, names)).toContain("WriteBinding 0=value @30");
});

test.for([
	"[(value as unknown)] = rows",
	"[value as unknown] = rows",
	"({ field: value as unknown } = rows)",
	"[...value as unknown] = rows",
	"({ ...value as unknown } = rows)",
	"[value.field as unknown, value[0] satisfies unknown] = rows",
	"[[value as unknown]] = rows",
	"for ([value as unknown] of rows);",
	"for ({ field: value as unknown } of rows);",
])("parses an asserted pattern target in %s", (statement) => {
	const source = `function fill(value, rows) { ${statement}; }`;
	const options = { ...MODULE, dialect: "typescript" } as const;
	const {
		functions: [written],
		names,
	} = parsed(source, options);
	expect(printHir(written!.body, names)).toMatch(/\bPatternSource to \d+ @\d+/);
});

test("an asserted pattern target cannot take an ungrouped default", () => {
	const source = "[value as unknown = 1] = rows;";
	expect(parseProgram(source, { ...MODULE, dialect: "typescript" })).toMatchObject({
		kind: "syntax",
		start: 18,
	});
});

test("an array pattern iterates a generic arrow from its surviving parenthesis", () => {
	const source =
		"function fill(value) { const [first] = <T>(item: T) => value; return first; }";
	const options = { ...MODULE, dialect: "typescript" } as const;
	const {
		functions: [written],
		names,
	} = parsed(source, options);
	expect(printHir(written!.body, names)).toMatch(/\bPatternSource to \d+ @42\b/);
});

test("a for-of assigns to an identifier spelled using before an iterable named of", () => {
	const source =
		"function take(using, of) { for (using of of [0, 1, 2]) {} return using; }";
	const {
		functions: [written],
		names,
	} = parsed(source, SLOPPY);
	const hir = printHir(written!.body, names);
	expect(hir).toContain("WriteBinding 0=using @32");
	expect(hir).toContain("GetElement @44");
	expect(hir).not.toContain("EndDisposal");
});

test("the HIR printer shows where a delayed pattern input ends", () => {
	const {
		functions: [written],
		names,
	} = parsed("function read({value}) { return value; }");
	expect(printHir(written!.body, names)).toMatch(/\bPatternSource to \d+ @\d+/);
});

test("labeled jumps retain the label's two source positions", () => {
	const source = "function collect() { again: while (true) { break again; } }";
	const {
		functions: [written],
		names,
	} = parsed(source);
	const hir = printHir(written!.body, names);
	expect(hir).toContain(`LabelName "again" @${source.indexOf("again")}`);
	expect(hir).toContain(`LabelName "again" @${source.lastIndexOf("again")}`);
});

test.for([
	["a bare async loop target", "for (async of values) {}"],
	["a call inside a destructuring target", "[target()] = values;"],
	["an escaped iteration delimiter", String.raw`for (item \u006ff values) {}`],
	["for await with in", "async function collect() { for await (item in values) {} }"],
	["a labeled function in a loop body", "for (;;) outer: inner: function take() {}"],
	["a resource declaration in a Script body", "using item = null;"],
	["a resource binding named let", "for (using let of values) {}"],
	["a for-of member target starting with let", "for (let.value of values) {}"],
	[
		"an escaped reserved binding after strict let",
		String.raw`"use strict"; let f\u006fr;`,
	],
] as const)("rejects %s", ([, source]) => {
	expect(parseProgram(source, SLOPPY)).toMatchObject({ kind: "syntax" });
});

test("a direct resource declaration in a switch clause is invalid", () => {
	const source = "function read() { switch (0) { case 0: using item = make(); } }";
	expect(parseProgram(source, MODULE)).toMatchObject({ kind: "syntax" });
});
test.for([
	"function collect() { for (let value = async of => of; ;); }",
	"async function collect() { for (value = await of(); ;); }",
	"function* collect() { for (value = yield of + offset; ;); }",
])("an identifier named of leaves a classic loop in %s", (source) => {
	const {
		functions: [written],
		names,
	} = parsed(source, SLOPPY);
	expect(printHir(written!.body, names)).toContain("EndFor @");
});

test("a nested array rest pattern opens its iterator at the inner bracket of a literal rest", () => {
	const source =
		"function unpack() { const [...[first, second]] = [3, 4]; return first + second; }";
	const [lowered] = loweredByCandidate(source);
	const { ir } = lowered!;
	const positions: Array<number> = [];
	for (let at = 0; at < ir.length; at++) {
		if (
			ir.op[at] === Op.Destructure ||
			(ir.op[at] === Op.Runtime && ir.a[at] === runtime("getIterator"))
		)
			positions.push(ir.position[at]!);
	}
	expect(positions).toEqual([30]);
});
test.each([
	"function load() { const crate = ¦await next(); }",
	"async function load() { crates.map((crate) => ¦await crate); }",
	"function load(crate = ¦await next()) {}",
	"class Crate { size = ¦await next(); }",
	"class Crate { static { ¦await next(); } }",
	"function load() { for ¦await (const crate of crates) {} }",
])("says where await is valid at the word in `%s`", (marked) => {
	const start = marked.indexOf("¦");
	const rejection = parseProgram(marked.replace("¦", ""), MODULE);
	expect(rejection).toMatchObject({
		message: "await is only valid in async functions and the top level bodies of modules",
		start,
		end: start + "await".length,
	});
});
