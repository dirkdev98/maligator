import { expect, test } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import type { ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import {
	analyzeOptions,
	candidateModule,
	evaluated,
	loweredByCandidate,
	SLOPPY,
} from "./frontend-testing.ts";
import type { Goal } from "./frontend-testing.ts";

function rejectionOf(source: string, options: ParseOptions): string {
	const result = parseProgram(source, options);
	return result instanceof Rejection ? result.kind : "accepted";
}

test("an arguments object assigned to a parameter maps the last occurrence", () => {
	const body = "if (b) { var a = arguments; } return a[0];";
	const source = `function f(a, b) { ${body} } function g(a, b, a) { ${body} }`;
	for (const [family, entries, first] of [
		["f", 5, Op.Runtime],
		["g", 6, Op.Undefined],
	] as const) {
		const ir = candidateCode(source, family, "sloppy");
		const object = ir.op.findIndex(
			(op, index) => op === Op.Runtime && ir.a[index] === runtime("argumentsObject"),
		);
		expect(ir.c[object]).toBe(entries);
		expect(ir.op[ir.operands[ir.b[object]! + 3]!]).toBe(first);
	}
});

/** A function of the candidate, by its name with those around it. */
function candidateCode(source: string, family: string, goal: Goal) {
	const { declarations } = lowerCandidateModule(
		"shelf.js",
		"dependency",
		source,
		analyzeOptions(goal),
	);
	const [found] = declarations.flatMap(({ families }) => families.get(family) ?? []);
	return found!.ir;
}

test("a same-name catch var can mutate the mapped parameter through arguments", () => {
	const source =
		"function f(a) { try { throw 0; } catch (a) { var a = arguments; a[0] = 7; } return a; }";
	expect(evaluated(loweredByCandidate(source, SLOPPY)[0]!, [3])).toBe(7);
});

test("a local Array binding does not affect a literal array's slice", () => {
	const source =
		"function f(value) { const Array = null; return [].slice.call(arguments); }";
	expect(evaluated(loweredByCandidate(source, SLOPPY)[0]!, [7, 9])).toEqual([7, 9]);
});

const EVAL_CODE = {
	strict: false,
	context: "function",
	receiver: { index: 0 },
	newTarget: 1,
	environments: [{ variables: 2, bindings: [] }],
	variableEnvironment: 0,
} as const;
const IN_METHOD = { ...EVAL_CODE, superHome: 3 };
const IN_CONSTRUCTOR = {
	...IN_METHOD,
	receiver: { index: 0, slot: 1 },
	superCall: { constructor: 4, invoke: 5 },
};
const IN_CLASS = {
	...EVAL_CODE,
	privateNames: [
		{ name: "size", index: 3 },
		{ name: "grow", index: 4, methods: { method: { index: 5, slot: 1 } } },
		{
			name: "area",
			index: 4,
			methods: { get: { index: 5, slot: 2 }, set: { index: 5, slot: 3 } },
		},
	],
};

test.for([
	["super() in a method", IN_METHOD, "super()"],
	["super() in a function of its own", IN_CONSTRUCTOR, "(function () { super(); })"],
	["a member of a parent in a function", EVAL_CODE, "super.a"],
	[
		"a member of a parent in a function of its own",
		IN_METHOD,
		"(function () { super.a; })",
	],
	["a private name that no class has", IN_CLASS, "this.#colour"],
] as const)("the code of a direct eval can't have %s", ([, layout, source]) => {
	const { superHome, superCall, privateNames } = {
		superHome: undefined,
		superCall: undefined,
		privateNames: [],
		...layout,
	};
	const context = {
		superProperty: superHome !== undefined,
		superCall: superCall !== undefined,
		privateNames: privateNames.map(({ name }) => `#${name}`),
	};
	expect(rejectionOf(source, { ...SLOPPY, eval: context })).toBe("syntax");
});

test("deleting a member of a parent has no name in the error of a call", () => {
	const source =
		"function make(Crate) { return class extends Crate { run() { (delete super.open)(); } }; }";
	const made = candidateModule(source).declarations.find(({ name }) => name === "make")!;
	expect([...made.names[PositionName.called].values()]).toEqual([
		"(delete (intermediate value))",
	]);
});

test("the names of a constructor count before those in the fields that it runs", () => {
	const source = `
		function make(Crate, note) {
			return class extends Crate {
				lid = class Tin { open() { return Tin; } };
				constructor() { super(); { const Tin = 1; note(() => Tin); } super(); }
			};
		}
		make();`;
	expect(candidateCode(source, "make/<class 1>", "module").bindings).toEqual([
		"Tin#2",
		"note",
		"Tin#3",
	]);
});

test.for([
	["a name that nothing declares", "class Box { run() { this.#a; } }"],
	["a name of a class in it", "class Box { a = class { #b; }; run() { this.#b; } }"],
	["a name outside of its class", "class Box { #a; } this.#a;"],
	["a name in what the class extends", "class Box extends Crate.#a { #a; }"],
	["a name that is there twice", "class Box { #a; #a() {} }"],
	["a name with two getters", "class Box { get #a() {} get #a() {} }"],
	[
		"a static and another accessor of a name",
		"class Box { static get #a() {} set #a(to) {} }",
	],
	["a private constructor", "class Box { #constructor() {} }"],
	["a private name in an object", "({ #a: 1 });"],
	["a private name that is deleted", "class Box { #a; run() { delete this.#a; } }"],
	["a private name alone", "class Box { #a; run() { return #a; } }"],
	[
		"a private name in more than one test",
		"class Box { #a; run(o) { return #a in #a in o; } }",
	],
	[
		"a private name after a tighter operator",
		"class Box { #a; run(o) { return 1 + #a in o; } }",
	],
	["a private member of a parent", "class Box extends Crate { #a; run() { super.#a; } }"],
	["an assignment to an optional member", "class Box { #a; run(o) { o?.#a = 1; } }"],
	["two constructors", "class Box { constructor() {} constructor() {} }"],
	["a getter for a constructor", "class Box { get constructor() {} }"],
	["a generator for a constructor", "class Box { *constructor() {} }"],
	["an async constructor", "class Box { async constructor() {} }"],
	["a field called constructor", "class Box { constructor = 1; }"],
	["a static field called constructor", "class Box { static constructor = 1; }"],
	["a static method called prototype", "class Box { static prototype() {} }"],
	["a static field called prototype", "class Box { static prototype = 1; }"],
	["super() without a parent", "class Box { constructor() { super(); } }"],
	["super() in a method", "class Box extends Crate { run() { super(); } }"],
	["super() in a field", "class Box extends Crate { a = super(); }"],
	[
		"super() in a function of a constructor",
		"class Box extends Crate { constructor() { function f() { super(); } } }",
	],
	["new super()", "class Box extends Crate { constructor() { new super(); } }"],
	["super outside of a method", "function f() { super.a; }"],
	["super alone", "class Box extends Crate { run() { super; } }"],
	["arguments in a field", "class Box { a = () => arguments; }"],
	["arguments in a static block", "class Box { static { arguments; } }"],
	[
		"arguments between ? and : in a static block",
		"class Box { static { a ? arguments : 1; } }",
	],
	["await in a static block", "class Box { static { await; } }"],
	["return in a static block", "class Box { static { return; } }"],
	["a jump out of a static block", "a: { class Box { static { break a; } } }"],
	["a declaration twice in a static block", "class Box { static { let a; var a; } }"],
	["with in a class", "class Box { run(o) { with (o) {} } }"],
	["a reserved name", "class let {}"],
	["a class without a name", "class {}"],
	["two fields on one line", "class Box { a = 1 b; }"],
	["a parameter of a getter", "class Box { get a(b) {} }"],
	["a class where a statement has to be", "if (a) class Box {}"],
	["a class that is there twice", "class Box {} class Box {}"],
] as const)("rejects %s", ([, source]) => {
	expect(rejectionOf(source, SLOPPY)).toBe("syntax");
});

test.for([
	["a decorator", "@mark class Box {}"],
	["a parameter property", "class Box { constructor(private a: number) {} }"],
] as const)("a TypeScript class can't have %s", ([, source]) => {
	expect(() =>
		lowerCandidateModule("shelf.ts", "dependency", source, analyzeOptions("module")),
	).toThrow(expect.objectContaining({ kind: "unsupported" }));
});
