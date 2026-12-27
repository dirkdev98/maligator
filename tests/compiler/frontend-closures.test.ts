import { describe, expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import { analyzeOptions, firstDifference } from "./frontend-evidence.ts";
import type { Goal } from "./frontend-evidence.ts";
import { foundPlans } from "./frontend-testing.ts";
import {
	controlModule,
	evaluated,
	loweredByCandidate,
	loweredByControl,
	MODULE,
	parsed,
	SLOPPY,
	withoutReceiver,
} from "./frontend-testing.ts";

function expectControlPlan(source: string, options = MODULE): void {
	const { functions, names } = parsed(source, options);
	const control = controlModule(source, options);
	for (const written of functions)
		expect(foundPlans(written, names)).toEqual(
			control.plans(written, names, written.start),
		);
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
	["a binding that nothing changes needs no cell", "const n = a(); return () => n;"],
	[
		"an assignment after the closure",
		"let n = 1; const read = () => n; n = 2; return read;",
	],
	["an assignment before the closure", "let n = 1; n = 2; return () => n;"],
	["an assignment by a closure", "let n = 0; return () => n++;"],
	["one that a closure in a closure assigns", "let n = 0; return () => () => { n = 1 };"],
	["a parameter that changes", "const read = () => a; a = 1; return read;"],
	["a `var` declared again", "var n = 1; const read = () => n; var n = 2; return read;"],
	["a function that uses itself", "const f = (i) => i && f(i - 1); return f;"],
	["one that uses itself in an expression", "const f = (a, (i) => f); return f;"],
	["an assignment of the closure itself", "let f; f = () => f; return f;"],
	[
		"what a loop writes for its next round",
		"let n = 0; while (a()) { b(() => n); n = 1 }",
	],
	["what a loop declares", "while (a()) { let n = 0; b(() => n); }"],
	["what a loop around writes", "let n; do { b(() => n) } while ((n = a()));"],
	["a variable of a `for`", "for (let i = 0; i < 3; i++) b(() => i);"],
	["one that its body changes", "for (let i = 0; i < 3; i++) { b(() => i); i++ }"],
	["one that its test changes", "for (let i = 0; i++ < 3; b(() => i)) a();"],
	[
		"one that its test changes without an update",
		"for (let i = 0; i++ < 3;) b(() => i);",
	],
	["one that only its update captures", "for (let i = 0; i < 3; i++, b(() => i)) a();"],
	["a `var` of a `for`", "for (var i = 0; i < 3; i++) b(() => i);"],
	[
		"a loop in a loop",
		"for (let i = 0; i < 3; i++) for (let j = i; j < 3; j++) b(() => i + j);",
	],
	[
		"scopes with the same name",
		"let n = 1; { let n = 2; b(() => n); n++ } return () => n;",
	],
	["a use before the declaration", "const read = () => n; let n = 1; return read;"],
	["blocks that start together", "{{ let n = 1; b(() => n); n = 2 }}"],
	[
		"a function used after its captures",
		"let n = 1; n = 2; return read; function read() { return n }",
	],
	["one used before them", "b(read); let n = 1; return n; function read() { return n }"],
	[
		"functions that use each other",
		"let n = 1; return even; function even() { return odd } function odd() { return n ? even : 0 }",
	],
	["a function that nothing uses", "let n = 1; n = 2; function read() { return n }"],
	[
		"one that only an unused one uses",
		"let n = 1; b(n); n = 2; function f() { return g } function g() { return n }",
	],
	[
		"a function that repeats a parameter",
		"let n = 1; return a; function a() { return n }",
	],
	[
		"a function declared twice",
		"let n = 1; b(f); n = 2; function f() { return n } function f() {}",
	],
	[
		"one that the first of two uses",
		"let n = 1; b(f); n = 2; function f() { return g } function g() { return n } function f() {}",
	],
	["a function that is assigned", "f = 1; return () => f; function f() {}"],
	["one that is a `var` before", "var f; b(f); return f; function f() { return f }"],
	["one that is a `var` after", "b(f); var f = 1; return () => f; function f() {}"],
	[
		"several functions at one statement",
		"b(); b(f, g); let m = 1; b(h); function h() { return f + m } function g() { return h } function f() {}",
	],
	[
		"a function that another one uses, which is made later",
		"g(); f(); function f() { return g } function g() {}",
	],
	[
		"a function that a statement uses which starts with a closure",
		"b(1); x => g(x); function g() {}",
	],
	["functions of a block", "{ let n = 1; b(f); n++; function f() { return n } }"],
	["one that its block doesn't use", "{ let n = 1; function f() { return n } n = 2 }"],
	[
		"functions in functions",
		"return outer; function outer() { let n = 1; return inner; function inner() { return a + n++ } }",
	],
	[
		"a default that captures",
		"return (c = () => d, d = 1) => { var d = 2; return () => d++ + c() };",
	],
	[
		"a default before a `var` that changes",
		"return (c = 1) => { var c; let d = 1; c = 2; return () => c + d++ };",
	],
	[
		"more names than one cell",
		"let x = 1, y = 2, z = 3; var v; b(() => x++ + y + z++ + v); v = 1; y = 1;",
	],
	["a function expression with a name", "return function self() { return () => self };"],
])("the binder plans closures as the control does: %s", (_, body) => {
	expectControlPlan(`function f(a, b) { "use strict"; ${body} }`);
	expectControlPlan(`function f(a, b) { ${body} }`, SLOPPY);
});

test.each([
	["its name in its methods", "class A { m() { return A } } return A;"],
	["its name in a static field", "return class A { static x = b(() => A); };"],
	["its name in a key", "return class A { [b(() => A)]() {} };"],
	["its name in the heritage", "return class A extends b(() => A) {};"],
	["a declaration that changes", "class A { m() { return A } } A = 1; return () => A;"],
	["what a method changes", "let n = 1; return class { m() { n++ } };"],
	["what changes after the class", "let n = 1; b(class { m() { return n } }); n = 2;"],
	[
		"what a key changes",
		"let n = 1; return class { m() { return n } [n++]() { return n } };",
	],
	[
		"a function that is first used in a class",
		"b(1); class A { m() { return g() } } function g() {}",
	],
	["the value of a field", "let n = 1; b(class { x = n; }); n = 2;"],
	["a closure in a field", "let n = 1; b(class { x = () => n; y = n++; });"],
	[
		"what a static field changes",
		"let n = 1; return class { m() { return n } static x = n++; };",
	],
	[
		"a `var` of a static block",
		"return class { static { var n = 1; b(() => n); n = 2 } };",
	],
	[
		"a lexical name of a static block",
		"return class { static { b(() => n); let n = 1; } };",
	],
	[
		"functions of a static block",
		"return class { static { let n = 1; b(f); n = 2; function f() { return n } } };",
	],
	[
		"`this` before `super`",
		"return class extends a { constructor() { super(); b(() => this) } };",
	],
	[
		"`this` in a loop with `super`",
		"return class extends a { constructor(c) { b(() => this + c); super(c = 1) } };",
	],
	[
		"a class in a class",
		"let n = 1; return class A { m() { return class B { x = [A, B, n++]; } } };",
	],
])("the binder plans a class as the control does: %s", (_, body) => {
	expectControlPlan(`function f(a, b) { ${body} }`);
	expectControlPlan(`function f(a, b) { ${body} }`, SLOPPY);
});

test("a function without others in it has no plan", () => {
	const { functions, names } = parsed("function f(a) { let b = a; b++; return b }");
	expect(foundPlans(functions[0]!, names)).toEqual({
		variables: [],
		innerVariables: new Map(),
		steps: [],
		functions: [],
	});
});

describe("a function in a block of sloppy code", () => {
	test.each([
		["is a `var` too once its block runs", "if (a) { b(f); function f() {} } return f;"],
		["has the `var` that is there", "var f = 1; { function f() {} } return f;"],
		["has the function that is there", "{ function f() {} } return f; function f() {}"],
		["leaves a parameter alone", "{ function a() {} } return a;"],
		[
			"leaves a lexical name around it alone",
			"{ let f = 1; { function f() {} } b(f) } return f;",
		],
		[
			"leaves a lexical name of the function alone",
			"let f = 1; { function f() {} } return f;",
		],
		[
			"can be declared twice",
			"{ function f() {} function f() { return 1 } b(f) } return f;",
		],
		[
			"counts for each of its blocks",
			"{ function f() {} } { function f() {} } return f;",
		],
		[
			"is hidden by the one of a block around it",
			"{ function f() {} { function f() {} } } return f;",
		],
		["is captured", "{ function f() { return f } } return () => f;"],
		["can change in its block", "{ f = 1; function f() {} b(f) } return f;"],
		[
			"is used from a function further out",
			"return () => { { function f() {} } return f };",
		],
		[
			"is the body of an `if`",
			"if (a) function f() { return a } else function f() {} return f;",
		],
		["has a label", "l: function f() {} { m: n: function f() { return a } } return f;"],
		[
			"is in a `switch`",
			"switch (a) { case 1: b(f); default: function f() { return a } } return f;",
		],
		[
			"is in a `catch` of its name",
			"try { a() } catch (f) { { function f() {} } b(f) } return f;",
		],
		[
			"is in a body with a scope of its own",
			"return (c = a) => { { function f() { return c } } return f };",
		],
		["is in a loop", "while (a--) { b(f); function f() { return a } } return f;"],
		[
			"is in another clause of a `switch` than what has its name",
			"switch (a) { case 1: let f = b; default: { function f() {} } }",
		],
		[
			"is in a static block",
			"return class { static { { function a() {} } } read() { return a } };",
		],
		[
			"has its name twice around it, of which nothing uses one",
			"function f() {} return class { static { function f() {} { let f = 1; { function f() {} } } } };",
		],
	])("%s", (_, body) => {
		expectControlRecord(`function g(a, b) { ${body} }`);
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
