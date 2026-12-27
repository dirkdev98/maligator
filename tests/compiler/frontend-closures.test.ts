import { runInNewContext } from "node:vm";
import { parseModule } from "meriyah";
import { describe, expect, test } from "vitest";
import { findCells } from "../../src/compiler/captured-bindings.ts";
import { planOf } from "../../src/compiler/frontend/closure-plan.ts";
import { BodyReader, Header } from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import type { NameTable } from "../../src/compiler/frontend/names.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import { firstDifference } from "./frontend-evidence.ts";
import {
	analyzeOptions,
	controlModule,
	evaluated,
	foundPlans,
	loweredByCandidate,
	loweredByControl,
	MODULE,
	parsed,
	SLOPPY,
	withoutReceiver,
} from "./frontend-testing.ts";
import type { Goal, PlanTree } from "./frontend-testing.ts";

function cellNames(
	written: FunctionHir,
	names: NameTable,
	plan: PlanTree,
): Array<string> {
	const reader = new BodyReader(written.body, names);
	return [
		...plan.variables.map(({ slot }) => reader.bindingName(slot)),
		...[...plan.innerVariables.values()].flatMap((cells) =>
			cells.map(({ slot }) => reader.bindingName(slot)),
		),
		...plan.steps.flatMap(({ cells }) =>
			cells.map(({ slot }) => reader.bindingName(slot)),
		),
		...written.functions.flatMap((child, index) =>
			cellNames(child, names, plan.functions[index]!),
		),
	].sort();
}
function expectCells(
	source: string,
	expected: ReadonlyArray<string>,
	options = MODULE,
): void {
	const {
		functions: [written],
		names,
	} = parsed(source, options);
	const control = controlModule(source, options);
	expect(cellNames(written!, names, foundPlans(written!, names))).toEqual(expected);
	expect(
		cellNames(written!, names, control.plans(written!, names, written!.start)),
	).toEqual(expected);
}

/** That both frontends make the same families of each function, in the same SSA. */
function expectControlRecord(source: string, options = SLOPPY): void {
	const families = (lowered: ReturnType<typeof loweredByControl>) =>
		lowered.map(({ families, names }) => ({
			names: Object.values(names),
			families: Array.from(families, ([name, { ir }]) => [name, withoutReceiver(ir)]),
		}));
	expect(families(loweredByCandidate(source, options))).toEqual(
		families(loweredByControl(source, options)),
	);
}

test.each([
	["a binding that nothing changes needs no cell", "const n = a(); return () => n;", []],
	[
		"an assignment after the closure",
		"let n = 1; const read = () => n; n = 2; return read;",
		["n"],
	],
	["an assignment before the closure", "let n = 1; n = 2; return () => n;", []],
	["an assignment by a closure", "let n = 0; return () => n++;", ["n"]],
	[
		"one that a closure in a closure assigns",
		"let n = 0; return () => () => { n = 1 };",
		["n"],
	],
	["a parameter that changes", "const read = () => a; a = 1; return read;", ["a"]],
	[
		"a `var` declared again",
		"var n = 1; const read = () => n; var n = 2; return read;",
		["n"],
	],
	["a function that uses itself", "const f = (i) => i && f(i - 1); return f;", []],
	["one that uses itself in an expression", "const f = (a, (i) => f); return f;", ["f"]],
	["an assignment of the closure itself", "let f; f = () => f; return f;", ["f"]],
	[
		"what a loop writes for its next round",
		"let n = 0; while (a()) { b(() => n); n = 1 }",
		["n"],
	],
	["what a loop declares", "while (a()) { let n = 0; b(() => n); }", []],
	["what a loop around writes", "let n; do { b(() => n) } while ((n = a()));", ["n"]],
	["a variable of a `for`", "for (let i = 0; i < 3; i++) b(() => i);", []],
	["one that its body changes", "for (let i = 0; i < 3; i++) { b(() => i); i++ }", ["i"]],
	["one that its test changes", "for (let i = 0; i++ < 3; b(() => i)) a();", ["i"]],
	[
		"one that its test changes without an update",
		"for (let i = 0; i++ < 3;) b(() => i);",
		[],
	],
	[
		"one that only its update captures",
		"for (let i = 0; i < 3; i++, b(() => i)) a();",
		[],
	],
	["a `var` of a `for`", "for (var i = 0; i < 3; i++) b(() => i);", ["i"]],
	[
		"a loop in a loop",
		"for (let i = 0; i < 3; i++) for (let j = i; j < 3; j++) b(() => i + j);",
		[],
	],
	[
		"scopes with the same name",
		"let n = 1; { let n = 2; b(() => n); n++ } return () => n;",
		["n"],
	],
	[
		"a use before the declaration",
		"const read = () => n; let n = 1; return read;",
		["n"],
	],
	["blocks that start together", "{{ let n = 1; b(() => n); n = 2 }}", ["n"]],
	[
		"a function used after its captures",
		"let n = 1; n = 2; return read; function read() { return n }",
		[],
	],
	[
		"one used before them",
		"b(read); let n = 1; return n; function read() { return n }",
		["n"],
	],
	[
		"functions that use each other",
		"let n = 1; return even; function even() { return odd } function odd() { return n ? even : 0 }",
		[],
	],
	["a function that nothing uses", "let n = 1; n = 2; function read() { return n }", []],
	[
		"one that only an unused one uses",
		"let n = 1; b(n); n = 2; function f() { return g } function g() { return n }",
		[],
	],
	[
		"a function that repeats a parameter",
		"let n = 1; return a; function a() { return n }",
		["n"],
	],
	[
		"a function declared twice",
		"let n = 1; b(f); n = 2; function f() { return n } function f() {}",
		[],
	],
	[
		"one that the first of two uses",
		"let n = 1; b(f); n = 2; function f() { return g } function g() { return n } function f() {}",
		[],
	],
	["a function that is assigned", "f = 1; return () => f; function f() {}", []],
	["one that is a `var` before", "var f; b(f); return f; function f() { return f }", []],
	["one that is a `var` after", "b(f); var f = 1; return () => f; function f() {}", []],
	[
		"several functions at one statement",
		"b(); b(f, g); let m = 1; b(h); function h() { return f + m } function g() { return h } function f() {}",
		["m"],
	],
	[
		"a function that another one uses, which is made later",
		"g(); f(); function f() { return g } function g() {}",
		[],
	],
	[
		"a function that a statement uses which starts with a closure",
		"b(1); x => g(x); function g() {}",
		["g"],
	],
	["functions of a block", "{ let n = 1; b(f); n++; function f() { return n } }", ["n"]],
	[
		"one that its block doesn't use",
		"{ let n = 1; function f() { return n } n = 2 }",
		["n"],
	],
	[
		"functions in functions",
		"return outer; function outer() { let n = 1; return inner; function inner() { return a + n++ } }",
		["n"],
	],
	[
		"a default that captures",
		"return (c = () => d, d = 1) => { var d = 2; return () => d++ + c() };",
		["d", "d"],
	],
	[
		"a default before a `var` that changes",
		"return (c = 1) => { var c; let d = 1; c = 2; return () => c + d++ };",
		["d"],
	],
	[
		"more names than one cell",
		"let x = 1, y = 2, z = 3; var v; b(() => x++ + y + z++ + v); v = 1; y = 1;",
		["v", "x", "y", "z"],
	],
	[
		"a function expression with a name",
		"return function self() { return () => self };",
		[],
	],
] as const)("chooses closure cells for %s", (_, body, cells) => {
	expectCells(`function f(a, b) { "use strict"; ${body} }`, cells);
	expectCells(`function f(a, b) { ${body} }`, cells, SLOPPY);
});

test.each([
	["its name in its methods", "class A { m() { return A } } return A;", []],
	["its name in a static field", "return class A { static x = b(() => A); };", []],
	["its name in a key", "return class A { [b(() => A)]() {} };", ["A"]],
	["its name in the heritage", "return class A extends b(() => A) {};", ["A"]],
	[
		"a declaration that changes",
		"class A { m() { return A } } A = 1; return () => A;",
		[],
	],
	["what a method changes", "let n = 1; return class { m() { n++ } };", ["n"]],
	[
		"what changes after the class",
		"let n = 1; b(class { m() { return n } }); n = 2;",
		["n"],
	],
	[
		"what a key changes",
		"let n = 1; return class { m() { return n } [n++]() { return n } };",
		["n"],
	],
	[
		"a function that is first used in a class",
		"b(1); class A { m() { return g() } } function g() {}",
		["g"],
	],
	["the value of a field", "let n = 1; b(class { x = n; }); n = 2;", ["n"]],
	["a closure in a field", "let n = 1; b(class { x = () => n; y = n++; });", ["n"]],
	[
		"what a static field changes",
		"let n = 1; return class { m() { return n } static x = n++; };",
		["n"],
	],
	[
		"a `var` of a static block",
		"return class { static { var n = 1; b(() => n); n = 2 } };",
		["n"],
	],
	[
		"a lexical name of a static block",
		"return class { static { b(() => n); let n = 1; } };",
		["n"],
	],
	[
		"functions of a static block",
		"return class { static { let n = 1; b(f); n = 2; function f() { return n } } };",
		["n"],
	],
	[
		"`this` before `super`",
		"return class extends a { constructor() { super(); b(() => this) } };",
		[],
	],
	[
		"`this` in a loop with `super`",
		"return class extends a { constructor(c) { b(() => this + c); super(c = 1) } };",
		["c", "this"],
	],
	[
		"a class in a class",
		"let n = 1; return class A { m() { return class B { x = [A, B, n++]; } } };",
		["n"],
	],
] as const)("chooses closure cells for %s in a class", (_, body, cells) => {
	expectCells(`function f(a, b) { ${body} }`, cells);
	expectCells(`function f(a, b) { ${body} }`, cells, SLOPPY);
});

test.each([
	["a captured parameter", "return () => a;", []],
	[
		"writes in both branches before capture",
		"let n; if (a) n = 1; else n = 2; b(() => n);",
		[],
	],
	[
		"writes in a loop that ends before capture",
		"let n = 0; while (a()) n++; b(() => n);",
		[],
	],
	[
		"writes to a fresh binding each round before capture",
		"while (a()) { let n = 1; n++; b(() => n); }",
		[],
	],
	["a fresh for-of binding", "for (const n of [1]) b(() => n);", []],
	["the scope of a for-of iterable before binding", "for (const n of b(() => n)) ;", []],
	[
		"a write to an inner shadow after capturing the outer binding",
		"let n = 1; b(() => n); { let n = 2; n++ }",
		[],
	],
	[
		"bindings initialized through a pattern",
		"const { n, item: [m = 1] } = a; b(() => n + m);",
		[],
	],
	[
		"a block function with an immutable self reference",
		"{ function read() { read() } read() }",
		[],
	],
	[
		"a later constant captured by a hoisted function",
		"b(read); function read() { return n } const n = 1;",
		["n"],
	],
	[
		"writes in the next round before the next capture",
		"let n = 0; while (a()) { n++; b(() => n) }",
		["n"],
	],
	[
		"writes from a for-of loop to an existing binding",
		"let n; for (n of [1]) b(() => n);",
		["n"],
	],
	[
		"writes to a captured counter in a loop with no update expression",
		"for (let n = 0; n < 3;) { b(() => n); n++ }",
		["n"],
	],
	[
		"a destructuring default that changes an earlier capture",
		"let n = 1; const [m = (n = 2)] = b(() => n);",
		["n"],
	],
	[
		"a destructuring default that captures a later binding",
		"const { m = b(() => n), n } = a;",
		["n"],
	],
	[
		"a nested pattern default that captures before a write",
		"let n = 1; const [[m = n++] = b(() => n)] = [];",
		["n"],
	],
	[
		"a switch test that captures before the default writes",
		"let n; switch (a) { default: n = 1; case b(() => n): }",
		["n"],
	],
	[
		"a receiver captured before super supplies it",
		"return class extends a { constructor() { const read = () => this; super(); read(); } };",
		["this"],
	],
	[
		"a shadowed binding outside a nested strict function",
		"let n = 1; function read() { { function n() {} } return () => n } read(); n = 2;",
		["n"],
	],
] as const)("chooses closure cells for %s", (_, body, cells) => {
	expectCells(`function f(a, b) { ${body} }`, cells);
});

test("shares the sloppy block function's outer binding with a closure", () => {
	expectCells(
		"function f() { { function load() {} } return () => load }",
		["load"],
		SLOPPY,
	);
});

test("shares the mutated inner binding when a closure also reads its outer namesake", () => {
	const source =
		"function f(report) { let item = 1; { let item = 2; report(() => item); item++ } return () => item; }";
	const { functions: [written], names } = parsed(source);
	const reader = new BodyReader(written!.body, names);
	const control = controlModule(source);
	const plans = [foundPlans(written!, names), control.plans(written!, names, written!.start)];
	for (const plan of plans) {
		const declarations = plan.steps.flatMap(({ cells }) =>
			cells.map(({ slot }) => reader.localPosition(slot)),
		);
		expect(declarations).toEqual([source.indexOf("item = 2")]);
	}
});

const SWITCH_CAPTURE =
	"function f(value) { switch (value) { case 1: let item = 1; break; default: return () => item; } }";

test("a switch binding captured in another clause has a cell", () => {
	const { functions: [written], names } = parsed(SWITCH_CAPTURE);
	expect(cellNames(written!, names, foundPlans(written!, names))).toEqual(["item"]);
	const [control] = parseModule(SWITCH_CAPTURE, { ranges: true }).body;
	if (control?.type !== "FunctionDeclaration") throw new Error("Missing function declaration");
	const cells = new Map<object, ReadonlyMap<string, number>>();
	findCells(control, cells, new WeakMap());
	expect([...new Set(cells.values())].flatMap((scope) => [...scope.keys()])).toEqual(["item"]);
});

test("a closure reads an uninitialized switch binding when its declaring clause was skipped", () => {
	for (const lower of [loweredByCandidate, loweredByControl]) {
		const [fn] = lower(SWITCH_CAPTURE);
		const read = evaluated(fn!, [0]) as () => unknown;
		expect(read).toThrow(ReferenceError);
	}
});

function hoistedSites(written: FunctionHir, names: NameTable, plan: PlanTree) {
	const reader = new BodyReader(written.body, names);
	return plan.steps
		.flatMap(({ at, functions }) => {
			reader.seek(at);
			const before = reader.position;
			return functions.map((pc) => {
				reader.seek(pc);
				const child = new BodyReader(written.functions[reader.operand]!.body, names);
				return [child.name(child.header(Header.name)), before] as const;
			});
		})
		.sort(([left], [right]) => left.localeCompare(right));
}

test("creates a function replacing a mapped parameter before arguments can read it", () => {
	const source = "function f(load, report) { report(arguments[0]); load(); function load() {} }";
	const { functions: [written], names } = parsed(source, SLOPPY);
	const plans = [
		foundPlans(written!, names),
		controlModule(source, SLOPPY).plans(written!, names, written!.start),
	];
	for (const plan of plans) {
		const sites = hoistedSites(written!, names, plan);
		expect(sites).toEqual([["load", expect.any(Number)]]);
		expect(sites[0]![1]).toBeLessThanOrEqual(source.indexOf("report(arguments"));
	}
});

test("creates the outer function before a sloppy block replaces it", () => {
	const source = "function f() { { function load() {} } load(); function load() {} }";
	const { functions: [written], names } = parsed(source, SLOPPY);
	const plans = [
		foundPlans(written!, names),
		controlModule(source, SLOPPY).plans(written!, names, written!.start),
	];
	for (const plan of plans) {
		const sites = hoistedSites(written!, names, plan);
		expect(sites.map(([name]) => name)).toEqual(["load", "load"]);
		expect(sites.every(([, at]) => at < source.indexOf("} load();"))).toBe(true);
	}
});

test.each([
	["a direct call", "x(); §a(); function a() {}", ["a"]],
	["a closure passed as an argument", "x(); §y(() => a); function a() {}", ["a"]],
	["an assignment", "x(); §a = 1; function a() {}", ["a"]],
	[
		"a call reaching several sibling declarations",
		"x(); §b(); y(a); function a() {} function b() { c() } function c() { a() }",
		["a", "b", "c"],
	],
	["a use inside a block", "x(); { §y(a) } function a() {}", ["a"]],
	[
		"a use after a lexical shadow goes out of scope",
		"{ let a; y(a) } §a(); function a() {}",
		["a"],
	],
	["an unused recursive function", "x(); function a() { a() }", []],
	[
		"a returned declaration following its capture",
		"let n = 1; n = 2; return §read; function read() { return n }",
		["read"],
	],
	[
		"a use before capture initialization",
		"§b(read); let n = 1; return n; function read() { return n }",
		["read"],
	],
	[
		"a returned declaration that reaches its sibling",
		"let n = 1; return §even; function even() { return odd } function odd() { return n ? even : 0 }",
		["even", "odd"],
	],
	["a statement beginning with a closure", "b(1); x => §g(x); function g() {}", ["g"]],
	[
		"a method's reference to a sibling declaration",
		"b(1); §class A { m() { return g() } } function g() {}",
		["g"],
	],
] as const)(
	"creates declarations at the first possible use through %s",
	(_, body, made) => {
		const marked = `function f(x, y) { ${body} }`;
		const source = marked.replace("§", "");
		const {
			functions: [written],
			names,
		} = parsed(source);
		const position = marked.indexOf("§");
		const expected = made.map((name) => [name, position]);
		const control = controlModule(source);
		expect(hoistedSites(written!, names, foundPlans(written!, names))).toEqual(expected);
		expect(
			hoistedSites(written!, names, control.plans(written!, names, written!.start)),
		).toEqual(expected);
	},
);

test("a function without others in it has no plan", () => {
	const { functions, names } = parsed("function f(a) { let b = a; b++; return b }");
	expect(planOf(new BodyReader(functions[0]!.body, names))).toEqual({
		variables: [],
		innerVariables: new Map(),
		steps: [],
		hoisted: new Map(),
		visible: [],
	});
});

/** A value, or for a function what that gives. */
function told(value: unknown): unknown {
	return typeof value === "function" ? { gives: told((value as () => unknown)()) } : value;
}

/** What `g(3, take)` gives to `take` one after another, and then what it returns. */
function outcomeOf(g: (a: number, take: (value: unknown) => void) => unknown) {
	const seen: Array<unknown> = [];
	const result = g(3, (value) => {
		seen.push(told(value));
	});
	return [...seen, told(result)];
}

describe("a function in a block of sloppy code", () => {
	test.each<[string, string, ReadonlyArray<unknown>]>([
		[
			"is a `var` too once its block runs",
			"if (a) { b(f); function f() { return 1; } } return f;",
			[{ gives: 1 }, { gives: 1 }],
		],
		[
			"has the `var` that is there",
			"var f = 1; b(f); { function f() { return 2; } } return f;",
			[1, { gives: 2 }],
		],
		[
			"has the function that is there",
			"b(f); { function f() { return 1; } } return f; function f() { return 2; }",
			[{ gives: 2 }, { gives: 1 }],
		],
		["leaves a parameter alone", "{ function a() {} } return a;", [3]],
		[
			"leaves a lexical name around it alone",
			"{ let f = 1; { function f() {} } b(f); } return typeof f;",
			[1, "undefined"],
		],
		[
			"leaves a lexical name of the function alone",
			"let f = 1; { function f() {} } return f;",
			[1],
		],
		[
			"can be declared twice",
			"{ function f() {} function f() { return 1; } b(f); } return f;",
			[{ gives: 1 }, { gives: 1 }],
		],
		[
			"counts for each of its blocks",
			"{ function f() { return 1; } } b(f); { function f() { return 2; } } return f;",
			[{ gives: 1 }, { gives: 2 }],
		],
		[
			"is hidden by the one of a block around it",
			"{ function f() { return 1; } { function f() { return 2; } b(f); } b(f); }",
			[{ gives: 2 }, { gives: 1 }, undefined],
		],
		[
			"is captured",
			"{ function f() { return f === a; } } a = f; return () => f();",
			[{ gives: true }],
		],
		["can change in its block", "{ f = 1; function f() {} b(f); } return f;", [1, 1]],
		[
			"is used from a function further out",
			"return () => { { function f() { return 1; } } return f; };",
			[{ gives: { gives: 1 } }],
		],
		[
			"is the body of an `if`",
			"if (a) function f() { return a; } else function f() {} return f;",
			[{ gives: 3 }],
		],
		[
			"has a label",
			"l: function f() {} { m: n: function f() { return a; } } return f;",
			[{ gives: 3 }],
		],
		[
			"is in a `switch`",
			"switch (a) { case 3: b(f); default: function f() { return a; } } return f;",
			[{ gives: 3 }, { gives: 3 }],
		],
		[
			"is in a `catch` of its name",
			"try { a(); } catch (f) { { function f() { return 1; } } b(typeof f); } return f;",
			["object", { gives: 1 }],
		],
		[
			"is in a body with a scope of its own",
			"return ((c = a) => { { function f() { return c; } } return f; })();",
			[{ gives: 3 }],
		],
		[
			"is in a loop",
			"while (a--) { b(f); function f() { return a; } } return f;",
			[{ gives: 2 }, { gives: 1 }, { gives: 0 }, { gives: -1 }],
		],
		[
			"is in another clause of a `switch` than what has its name",
			"switch (a) { case 1: let f = b; default: { function f() { return 1; } b(f); } }",
			[{ gives: 1 }, undefined],
		],
		[
			"is in a static block",
			"return class { static { { function a() {} } b(typeof a); } static read() { return a; } }.read();",
			["number", 3],
		],
		[
			"has its name twice around it, of which nothing uses one",
			"function f() { return 1; } class C { static { function f() { return 2; } b(f); { let f = 3; { function f() {} } b(f); } } } return f;",
			[{ gives: 2 }, 3, { gives: 1 }],
		],
	])("%s", (_, body, expected) => {
		const source = `function g(a, b) { ${body} }`;
		expectControlRecord(source);
		const [candidate] = loweredByCandidate(source, SLOPPY).slice(-1);
		expect({
			node: outcomeOf(runInNewContext(`(${source})`) as Parameters<typeof outcomeOf>[0]),
			records: outcomeOf((a, take) => evaluated(candidate!, [a, take])),
		}).toEqual({ node: expected, records: expected });
	});
});

test.each([
	[
		"a `var` that gets one function after another",
		"function g() { var f = () => f; var f = () => 1; return f; }",
	],
	[
		"a `var` that replaces a function",
		"function g() { function f() {} var f = 1; return () => f; }",
	],
	[
		"a function that is made after a use of another name",
		"function g() { a; var f = 3; function f() {} }",
	],
	[
		"a `var` that gives the parameter of a `catch` a function",
		"function g() { try { a(); } catch (f) { var f = () => f; return f; } }",
	],
	[
		"a `var` with the name of a class in a default",
		"function g([a = class C {}, b]) { var C; return [a, b, C]; }",
	],
	[
		"a parameter that a function in a block has the name of",
		"function g(a, read = () => a) { { function a() {} } return read; }",
	],
	[
		"`arguments` for a function in a block",
		"function g(a, read = () => arguments[0]) { { function arguments() {} } return [arguments, read]; }",
	],
	[
		"`arguments` for a function of the body, which nothing uses",
		"function g() { function arguments() { return 1; } }",
	],
	[
		"`arguments` for functions in each other",
		"function g() { function arguments() { { function arguments() {} } } return arguments; }",
	],
])("records of %s", (_, source) => {
	expectControlRecord(source);
});

test("a function and a `var` of one name in a static block share a cell, unlike in the control", () => {
	const source =
		"function g(b) { class A { static { function c() {} const read = () => c; b(read()); { var c = 4; } b(read()); } } }";
	const [candidate, control] = [loweredByCandidate, loweredByControl].map((lower) => {
		const lowered = lower(source, SLOPPY).at(-1)!;
		const seen: Array<unknown> = [];
		evaluated(lowered, [(value: unknown) => seen.push(value)]);
		return { seen, cells: lowered.families.get("g/read")!.ir.bindings };
	});
	expect(candidate).toEqual({ seen: [expect.any(Function), 4], cells: ["c"] });
	expect(control).toEqual({ seen: [expect.any(Function), 4], cells: ["c#2"] });
});

test.each([
	[
		"a function that one in the block of a `catch` replaces is there before it",
		"function g(a) { function c() { return 1; } try { throw 0; } catch (c) { { function c() { return 2; } } } return c(); }",
		2,
		1,
	],
	[
		"a parameter follows `arguments` in a `catch` that gives those to its own name",
		"function g(a) { try { throw 5; } catch (a) { var a = arguments; a[0] = 7; } return a; }",
		7,
		3,
	],
])("%s, unlike in the control", (_, source, candidate, control) => {
	const results = [loweredByCandidate, loweredByControl].map((lower) =>
		evaluated(lower(source, SLOPPY).at(-1)!, [3]),
	);
	expect(results).toEqual([candidate, control]);
});

test("classes of one name in a pattern and its value are numbered as written, and as they run in the control", () => {
	const source =
		"function g() { const [a = class C { m() { return C; } }] = [class C { m() { return C; } }]; return a; }";
	const [candidate, control] = [loweredByCandidate, loweredByControl].map((lower) => [
		...lower(source, SLOPPY)[0]!.families.get("g")!.ir.bindings,
	]);
	// The class of the value runs first, so it comes first in both.
	expect(candidate).toEqual(["C#2", "C"]);
	expect(control).toEqual(["C", "C#2"]);
});

test.each<[string, Goal, string]>([
	[
		"functions that the first statement needs before what they use is declared",
		"commonjs",
		"b(); function b() { return d; } let d = 1;",
	],
	[
		"a pattern of names that other code can reach",
		"module",
		"const [first, second] = a(); export function read() { return first + second; }",
	],
])("a whole file with %s", (_, goal, source) => {
	const [candidate, control] = [lowerCandidateModule, lowerModuleDeclarations].map(
		(lower) => lower("crate.js", "dependency", source, analyzeOptions(goal)).declarations,
	);
	expect(firstDifference(candidate, control)).toBeUndefined();
});

test.each([
	["{ let f; function f() {} }", "Identifier 'f' has already been declared"],
	["try {} catch (f) { { var f; let f; } }", "Identifier 'f' has already been declared"],
	["{ function f() {} let f }", "Identifier 'f' has already been declared"],
	[
		"'use strict'; { function f() {} function f() {} }",
		"Identifier 'f' has already been declared",
	],
	["{ function f() {} function* f() {} }", "Identifier 'f' has already been declared"],
	["{ function* f() {} function f() {} }", "Identifier 'f' has already been declared"],
	["{ function f() {} var f }", "Identifier 'f' has already been declared"],
])("a block rejects two declarations of one name: %s", (body, message) => {
	expect(() => parsed(`function g() { ${body} }`, SLOPPY)).toThrow(message);
});

test("a module can't export a name of the block that it starts with", () => {
	expect(() => parsed("{ const a = 1 } export { a }")).toThrow(
		"Export 'a' is not defined in module",
	);
});
