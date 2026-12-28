import { describe, expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import type { RuntimeName } from "../../src/compiler/runtime-operations.ts";
import { evaluated, loweredFunctions, MODULE, SLOPPY } from "./lowering-testing.ts";
import type { Lowered } from "./lowering-testing.ts";

/** How often a function asks the runtime for something, not counting those in it. */
function requests({ ir }: Lowered, name: RuntimeName): number {
	return ir.op.filter((op, at) => op === Op.Runtime && ir.a[at] === runtime(name)).length;
}

const sloppy = (source: string) =>
	loweredFunctions(source, { ...SLOPPY, directEval: true })[0]!;

describe("a sloppy function makes an object of its receiver", () => {
	test.each([
		["a comment", "function f(a) { /* this */ return a }"],
		["a string", "function f(a) { return a + 'this' }"],
		["a template", "function f(a) { return `this ${a}` }"],
		["a regular expression", "function f(a) { return /this/.test(a) }"],
		["a property", "function f(a) { return a.this }"],
		["a key", "function f(a) { return { this: a } }"],
		["an ordinary function in it", "function f() { return function () { return this } }"],
		["a method in it", "function f() { return { m() { return this } } }"],
		["a field in it", "function f() { return class { x = this } }"],
		["a static field in it", "function f() { return class { static x = this } }"],
		["a static block in it", "function f(a) { return class { static { a(this) } } }"],
		[
			"a class constructor in it",
			"function f() { return class { constructor() { this.x = 1 } } }",
		],
		[
			"an ordinary function with an `eval`",
			"function f() { return function () { eval('this') } }",
		],
	])("not for a `this` in %s", (_, source) => {
		expect(requests(sloppy(source), "sloppyThis")).toBe(0);
	});

	test.each([
		["its own code", "function f() { return this }"],
		["an escape beside it", "function f() { var \\u0061; return this }"],
		["a parameter", "function f(a = this) { return a }"],
		["an arrow function in it", "function f() { return () => () => this }"],
		["the heritage of a class in it", "function f() { return class extends this.A {} }"],
		[
			"a computed key of a class in it",
			"function f() { return class { [this.a]() {} } }",
		],
		["what an `eval` in it can run", "function f(a) { return eval(a) }"],
		[
			"what an `eval` in an arrow function can run",
			"function f(a) { return () => eval(a) }",
		],
	])("once for a `this` in %s", (_, source) => {
		expect(requests(sloppy(source), "sloppyThis")).toBe(1);
	});
});

describe("a function has an object of its arguments", () => {
	test.each([
		["a constant of a block", "function f() { { let arguments = 1; return arguments } }"],
		[
			"a function in a block with that as its parameter",
			"function f() { return ((arguments) => arguments)(1) }",
		],
		["the head of a loop", "function f(a) { for (const arguments of a) a(arguments) }"],
		[
			"a caught error",
			"function f(a) { try { a() } catch (arguments) { return arguments } }",
		],
		["a parameter", "function f(arguments) { return arguments }"],
		[
			"a function of its own",
			"function f() { return arguments; function arguments() {} }",
		],
		["a `let` of its own", "function f() { let arguments = 1; return arguments }"],
		["a property", "function f(a) { return a.arguments }"],
		["a key", "function f(a) { return { arguments: a } }"],
		["a class key", "function f() { return class { arguments; } }"],
		["a comment", "function f(a) { /* arguments */ return a }"],
		[
			"an ordinary function in it",
			"function f() { return function () { return arguments } }",
		],
		["a `var` that nothing reads", "function f(a) { var arguments; return a }"],
	])("not for %s with that name", (_, source) => {
		const written = sloppy(source);
		expect(requests(written, "argumentsObject")).toBe(0);
		expect(requests(written, "newContext")).toBe(0);
	});

	test.each([
		["its own code", "function f() { return arguments }"],
		[
			"code beside a block that declares the name",
			"function f() { { let arguments = 1; } return arguments }",
		],
		[
			"code before a block that declares the name",
			"function f() { g(arguments); { let arguments = 1; } }",
		],
		["an arrow function in it", "function f() { return () => arguments }"],
		["a parameter", "function f(a = arguments) { return a }"],
		["a `var` of that name", "function f() { var arguments; return arguments }"],
		[
			"a `var` in the body behind a parameter with a value",
			"function f(a = 1) { var arguments; return arguments }",
		],
		["a shorthand property", "function f() { return { arguments } }"],
		["`typeof`", "function f() { return typeof arguments }"],
		["what an `eval` in it can run", "function f(a) { return eval(a) }"],
	])("for a use in %s", (_, source) => {
		expect(requests(sloppy(source), "argumentsObject")).toBe(1);
	});

	test("that starts a `var` of its name, which code can assign", () => {
		const read = sloppy("function f(a) { var arguments; return arguments[0] }");
		expect(evaluated(read, [7])).toBe(7);
		const written = sloppy("function f(a) { var arguments = a; return arguments }");
		expect(evaluated(written, [7])).toBe(7);
	});

	test("without cells for parameters that only code with others of their name assigns", () => {
		const source = `function f(a) {
			const list = [1, 2].map((a) => { a++; return a; });
			{ let a = 3; a++; }
			return arguments[0] + list.length;
		}`;
		expect(requests(sloppy(source), "newContext")).toBe(0);
		expect(evaluated(sloppy(source), [7])).toBe(9);
	});

	test.each([
		["itself", "function f(a) { a++; return arguments[0] }"],
		["in an arrow function", "function f(a) { (() => { a++ })(); return arguments[0] }"],
		[
			"in a function two deep",
			"function f(a) { (() => () => { a++ })()(); return arguments[0] }",
		],
		["in a block", "function f(a) { { var a = 8 } return arguments[0] }"],
		["in a pattern", "function f(a) { [a] = [8]; return arguments[0] }"],
	])("that shares the parameters which the function assigns %s", (_, source) => {
		expect(evaluated(sloppy(source), [7])).toBe(8);
	});
});

describe("a call of itself that a function ends with", () => {
	/** How many calls the function still makes that aren't of the runtime. */
	const calls = ({ ir }: Lowered) =>
		ir.op.filter((op) => op === Op.Call || op === Op.CallValue).length;
	const next = (body: string): Lowered => {
		const source = `function f(a, n) { const sum = function next(o, i, s) { ${body} }; return sum(a, n, 0) }`;
		const [written] = loweredFunctions(source, MODULE);
		return { ...written!, ir: written!.families.get("f/next")!.ir };
	};

	test.each([
		[
			"reads a property `arguments`",
			"if (i === 0) return s; return next(o, i - 1, s + o.arguments);",
		],
		[
			"reads a property `this`",
			"if (i === 0) return s; return next(o, i - 1, s + o.this);",
		],
		[
			"has the word in a comment",
			"/* arguments, this */ if (i === 0) return s; return next(o, i - 1, s + 1);",
		],
		[
			"has an ordinary function that uses both",
			"o.m = function () { return [this, arguments] }; if (i === 0) return s; return next(o, i - 1, s + 1);",
		],
		[
			"has a class whose static code uses `this`",
			"class A { static x = this } if (i === 0) return s; return next(o, i - 1, s + 1);",
		],
	])("goes on in the same call if it %s", (_, body) => {
		expect(calls(next(body))).toBe(0);
	});

	test.each([
		["its `arguments`", "if (i === 0) return arguments.length; return next(o, i - 1);"],
		["its `new.target`", "if (i === 0) return new.target; return next(o, i - 1);"],
		[
			"the `this` of an arrow function in it",
			"o.m = () => this; if (i === 0) return s; return next(o, i - 1);",
		],
	])("is a call if it uses %s", (_, body) => {
		expect(calls(next(body))).toBeGreaterThan(0);
	});
});
