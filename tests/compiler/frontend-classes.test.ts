import { expect, test } from "vitest";
import type { ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { compareFrontends, MODULE, SLOPPY } from "./frontend-testing.ts";

const STRICT_SCRIPT: ParseOptions = { ...SLOPPY, strict: true };

function rejectionOf(source: string, options: ParseOptions): string {
	const result = parseProgram(source, options);
	return result instanceof Rejection ? result.kind : "accepted";
}

test.for([
	["reads its receiver at each use", "function f() { return this.a + this.b(); }"],
	[
		"gives the receiver at its entry to its arrow functions",
		"function f() { return [() => this.a, () => () => this]; }",
	],
	[
		"reads the captured receiver itself once an arrow function has it",
		"function f(g) { g(() => this); return this; }",
	],
	[
		"has a receiver of its own in each function that isn't an arrow",
		"function f() { return function () { return () => this; }; }",
	],
	["reads new.target of its call", "function f() { return new.target === f; }"],
	[
		"gives new.target to its arrow functions",
		"function f() { return () => () => new.target; }",
	],
	[
		"keeps calling itself where it reads its receiver",
		"function f() { return function g(n) { return n ? g(this.next) : n; }; }",
	],
	[
		"names a receiver in the error of a call",
		"function f() { this.run(); this(); new.target(); }",
	],
] as const)("a function %s", ([, source]) => {
	for (const options of [MODULE, SLOPPY, STRICT_SCRIPT])
		expect(compareFrontends(source, options).different).toEqual([]);
});

test("sloppy code makes an object of its receiver once and only where it uses that", () => {
	const source = "function f() { return () => this; } function g() { return 'this'; }";
	const { different, withoutReceiver } = compareFrontends(source, SLOPPY);
	expect({ different, withoutReceiver }).toEqual({ different: [], withoutReceiver: 1 });
});

const SUSPENDED = [
	["settles its result", "return g(await a);"],
	["settles the end of its statements", "await a; g(b);"],
	["rejects what it throws", "if (await a) throw b; g();"],
	[
		"awaits in a loop with jumps",
		"for (;;) { if (await a) break; if (await b) continue; g(); }",
	],
	["awaits in a condition", "return await a && !(await b) ? await g() : b;"],
	[
		"runs its finalizers before it settles",
		"try { return await a; } finally { await g(); }",
	],
	["catches a rejection", "try { await a; } catch (e) { return e; }"],
	["names an awaited value in the error of a call", "(await a)(); (await a).run();"],
	[
		"reads what belongs to its call after it resumed",
		"await a; return [this, new.target];",
	],
	[
		"gives what belongs to its call to arrow functions",
		"await a; return () => [this, new.target];",
	],
	["declares variables", "var c = await a; let d = c; return () => d;"],
] as const;

test.for(SUSPENDED)("an async function %s", ([, body]) => {
	const source = `
		function around(g, a, b) {
			async function declared(a, b) { ${body} }
			return [declared, async function () { ${body} }];
		}`;
	for (const options of [MODULE, SLOPPY])
		expect(compareFrontends(source, options).different).toEqual([]);
});

test("async arrow functions take each form of parameters and body", () => {
	const source = `
		function f(g) {
			const one = async x => await x;
			const none = async () => { await g(); return this; };
			const two = async (x, y) => (await x) + (await y);
			return [one, none, two, async (x) => async () => await x];
		}`;
	expect(compareFrontends(source).different).toEqual([]);
});

test("async is a name where no function follows it", () => {
	const source = `
		function f(async, g) {
			async(g); async.x; async = g;
			async
			function h() {}
			return async;
		}`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test.for([
	["hands out each operand", "yield a; yield; return yield b;"],
	[
		"takes the longest operand",
		"const c = yield a ? b : yield, d = [yield, yield a]; g(c, d);",
	],
	["ends an operand at a line break", "yield\na; yield\n+b;"],
	["delegates", "const c = yield* a; return yield* g(c);"],
	[
		"runs its finalizers when it is closed",
		"try { yield a; } finally { g(); } return b;",
	],
	["catches what it is resumed with", "try { yield a; } catch (e) { return e; }"],
	["initializes its variables when it starts", "var c; let d = () => c; yield d; c = a;"],
	[
		"reads what belongs to its call after it resumed",
		"yield a; return [this, new.target];",
	],
	["throws", "yield a; throw b;"],
	["returns nothing", "yield a; if (b) return; g();"],
] as const)("a generator %s", ([, body]) => {
	const source = `
		function around(g, a, b) {
			function* sync(a, b) { ${body} }
			async function* async(a, b) { ${body} }
			return [sync, async, function* () { ${body} }];
		}`;
	for (const options of [MODULE, SLOPPY])
		expect(compareFrontends(source, options).different).toEqual([]);
});

test("an async generator awaits between what it yields", () => {
	const source = `
		function around(g) {
			return async function* (a) { yield await a; await (yield g()); return await a; };
		}`;
	expect(compareFrontends(source).different).toEqual([]);
});

test("await and yield are names outside of the functions that suspend", () => {
	const source = `
		function f(await, yield) {
			var g = function* (a) { return () => { var yield = a; return yield; }; };
			var h = async function () { return () => { var await = yield; return await; }; };
			return [await, yield, g, h];
		}`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test.for([
	["reads its elements", "return arguments[0] + arguments[g];"],
	["reads its length", "return arguments.length;"],
	["passes it on", "return g.apply(this, arguments);"],
	["gives it to arrow functions", "return () => arguments;"],
	["keeps it in a variable", "var args = arguments; return () => args;"],
	["has a var of that name", "var arguments; return arguments;"],
	["gives a var of that name a value", "var arguments = g(); return arguments;"],
	["has only a var of that name", "var arguments = a;"],
	["assigns it", "arguments = a; return arguments;"],
	["has a let of that name in a block", "{ let arguments = a; g(arguments); } return a;"],
	["has a let of that name", "let arguments = a; return arguments;"],
	["declares a function of that name", "function arguments() {} return arguments;"],
	[
		"declares a var and a function of that name",
		"var arguments; function arguments() {} return arguments;",
	],
	[
		"declares a function of that name in a block",
		"{ function arguments() {} } return arguments;",
	],
	[
		"has an arrow function with a parameter of that name",
		"return (arguments) => arguments;",
	],
	[
		"has another function that reads its own",
		"return function () { return arguments; };",
	],
	[
		"shares it with functions in it",
		"var c = () => { arguments = a; }; c(); return arguments;",
	],
	[
		"catches something of that name",
		"try { g(); } catch (arguments) { return arguments; }",
	],
	["probes it", "return typeof arguments;"],
	["reads a property of that name", "return a.arguments;"],
] as const)("a sloppy function that %s", ([, body]) => {
	const source = `function f(a, g) { ${body} }`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
	expect(compareFrontends(`function f() { ${body} }`, SLOPPY).different).toEqual([]);
});

test.for([
	["reads its elements", "return arguments[0] + arguments.length;"],
	["gives it to arrow functions", "return () => arguments;"],
	[
		"reads it in a loop",
		"for (let i = 0; i < arguments.length; i++) g(arguments[i], () => i);",
	],
	[
		"reads it beside a variable in a cell",
		"let b = a; const c = () => b; b = arguments; return c;",
	],
] as const)("a strict function that %s", ([, body]) => {
	const source = `
		function f(a, g) { ${body} }
		function outer(g) {
			return [async function (a) { ${body} }, function* (a) { ${body} }];
		}`;
	expect(compareFrontends(source).different).toEqual([]);
});

test("only the control makes a function called arguments that nothing uses", () => {
	const { different } = compareFrontends(
		"function f() { function arguments() {} }",
		SLOPPY,
	);
	expect(different.at(-1)).toMatch(/ makes f and not f\/arguments,f$/);
});

test("a parameter or function called arguments hides the object", () => {
	const source = `
		function f(arguments) { return () => arguments; }
		function g(a) { return function arguments() { return a; }; }
		function h() { return function arguments(b) { return arguments; }; }`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test("a function reads its arguments before a parameter has its default", () => {
	const source = `
		function f(a, b = arguments[0]) { return [b, arguments]; }
		function g(a, b = () => arguments) { var c = a; return () => [b, c]; }
		function h(a, ...rest) { a = rest; return arguments[0]; }`;
	for (const options of [MODULE, SLOPPY])
		expect(compareFrontends(source, options).different).toEqual([]);
});

test.for([
	["writes a parameter and reads an element", "a = b; return arguments[0];"],
	["writes a parameter and reads the length", "a = b; return arguments.length;"],
	["writes a parameter in a function in it", "return [() => { a++; }, arguments[0]];"],
	["repeats a parameter as a var", "var a; return arguments[0];"],
	["repeats a parameter as a function", "function a() {} return arguments[0];"],
	["reads only elements", "return arguments[0] + arguments[b].c;"],
	["reads a key that it is", "return b[arguments];"],
	["writes an element", "arguments[0] = b; return a;"],
	["updates the length", "arguments.length++; return a;"],
	["deletes an element", "delete arguments[0]; return a;"],
	["calls an element", "return arguments[0](a);"],
	["calls an element that may be missing", "return b(arguments?.[0]);"],
	["reads an element that may be missing", "return arguments?.[0];"],
	["copies it", "var c = Array.prototype.slice.call(arguments, 1); return [a, c];"],
	["copies it with a literal", "var c = [].slice.call(arguments); return [a, c];"],
	[
		"copies it where Array is something else",
		"var Array = b; return Array.prototype.slice.call(arguments);",
	],
	["passes it on last", "return b.apply(a, arguments);"],
	["passes it on and reads a parameter", "b.apply(null, arguments); return a;"],
	["passes it on in a loop", "while (b) b.apply(null, arguments);"],
	["passes it on beside a function", "c(() => a); return b.apply(null, arguments);"],
	["passes it as another argument", "return b.apply(arguments, []);"],
	["passes it to a function", "return b(arguments);"],
	["reads a variable that has it", "var c = arguments; return c[0] + c.length;"],
	["passes a variable on that has it", "var c = arguments; return b.apply(null, c);"],
	["copies a variable that has it", "var c = arguments, d = c; return d;"],
	["hands it out in an arrow function", "return () => b.apply(null, arguments);"],
	["has a cell for a parameter", "var c = () => a; a = b; return [c, arguments];"],
	[
		"has a cell beside those of the parameters",
		"var c = () => d, d; d = a; return [c, arguments];",
	],
	["returns it", "return arguments;"],
] as const)("a sloppy function with parameters that %s", ([, body]) => {
	const source = `
		function f(a, b) { ${body} }
		function g(a, b, a) { ${body} }`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test.for([
	"function f() { await x; }",
	"function f() { return async function await() {}; }",
	"function f() { return function* yield() {}; }",
	"function f() { return async (await) => 1; }",
	"function f() { return async await => 1; }",
	"function f() { return async function () { return (await) => 1; }; }",
	"function f() { return function* () { return (yield) => 1; }; }",
	"function f() { return async function () { return await x ** 2; }; }",
	"function f() { return function* () { return 1 + yield 2; }; }",
	"function f() { return function* () { yield\n* 2; }; }",
	"function f() { return function* () { (yield) = 1; }; }",
	"function f() { if (x) async function g() {} }",
	"function f() { if (x) function* g() {} }",
	"function f() { return async function () { aw\\u0061it x; }; }",
	"function f() { return function* () { yi\\u0065ld 1; }; }",
	"function f() { return new.targe; }",
	"function f() { new.target = 1; }",
	"var f = () => new.target;",
])("is no program: %s", (source) => {
	expect(rejectionOf(source, SLOPPY)).toBe("syntax");
});
