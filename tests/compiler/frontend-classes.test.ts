import { expect, test } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import type { ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { analyzeOptions, firstDifference } from "./frontend-evidence.ts";
import type { Goal } from "./frontend-evidence.ts";
import { candidateModule, compareFrontends, MODULE, SLOPPY } from "./frontend-testing.ts";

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

test("sloppy code makes an object of its receiver once", () => {
	const source =
		"function f() { return [this, () => this]; } function g() { return 'this'; }";
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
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
	["declares a function of that name and uses none", "function arguments() {}"],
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
	["writes a parameter and catches arguments", "a = 1; try {} catch (arguments) {}"],
	["writes a parameter and takes arguments apart", "a = 1; { let { arguments } = b; }"],
	[
		"writes a parameter in a function called arguments",
		"var arguments = 1; { function arguments() { a = 5; } }",
	],
	[
		"has an arrow function with a function called arguments",
		"var arguments; var a = () => { if (a) { function arguments() {} } };",
	],
	[
		"has a function with the name of a variable that has it",
		"var c = arguments; { function c() {} }",
	],
	[
		"declares a parameter again with what it passes it on to",
		"{ let a = b.apply(null, arguments); }",
	],
	[
		"passes it on and declares a parameter again",
		"b.apply(null, arguments); { let a = 1; }",
	],
] as const)("a sloppy function with parameters that %s", ([, body]) => {
	const source = `
		function f(a, b) { ${body} }
		function g(a, b, a) { ${body} }`;
	expect(compareFrontends(source, SLOPPY).different).toEqual([]);
});

test("an arguments object assigned to a parameter maps the last occurrence", () => {
	const body = "if (b) { var a = arguments; } return a[0];";
	const source = `function f(a, b) { ${body} } function g(a, b, a) { ${body} }`;
	for (const [family, entries, first] of [["f", 5, Op.Runtime], ["g", 6, Op.Undefined]] as const) {
		const ir = candidateCode(source, family, "sloppy");
		const object = ir.op.findIndex((op, index) => op === Op.Runtime && ir.a[index] === runtime("argumentsObject"));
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

// The control tells such a `var` from an assignment, and has the parameters share no cells for it.
test("a var that a catch parameter hides gets the arguments like an assignment", () => {
	const [declared, assigned] = ["var a = arguments;", "a = arguments;"].map((store) => {
		const source = `function f(a) { try {} catch (a) { ${store} } } f();`;
		return candidateCode(source, "f", "sloppy").op;
	});
	expect(declared).toEqual(assigned);
});

// The control asks what `Array` is there, which a literal doesn't use.
test("a literal copies the arguments the same where Array is something else", () => {
	const [hidden, global] = ["let Array = 1;", ""].map((declaration) => {
		const copies = "function g(a) { [].slice.call(arguments); return a; }";
		const source = `function f() { ${declaration} return ${copies}; } f();`;
		return candidateCode(source, "f/g", "sloppy").op;
	});
	expect(hidden).toEqual(global);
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

function moduleDifference(
	source: string,
	goal: Goal = "module",
	file = "shelf.js",
	options: Pick<AnalyzeOptions, "evalPolicy" | "evalCode"> = {},
) {
	const [candidate, control] = [lowerCandidateModule, lowerModuleDeclarations].map(
		(lower) => lower(file, "dependency", source, { ...analyzeOptions(goal), ...options }),
	);
	return (
		firstDifference(candidate!.inputs, control!.inputs, "$.inputs") ??
		firstDifference(candidate!.declarations, control!.declarations, "$.declarations")
	);
}

const CLASSES = [
	["has nothing in it", "class Box {} return [Box, class {}, class Tin {}];"],
	["extends another one", "class Box extends Crate {} return class extends Crate {};"],
	["evaluates what it extends", "return class extends (note(key), Crate) {};"],
	[
		"has a constructor",
		"return class { constructor(a, { b }, c = 2, ...d) { this.sum = a + b + c + d.length; } };",
	],
	[
		"has methods and accessors",
		"class Box { get size() { return 1; } set size(to) {} open() {} static make() { return Box; } } return Box;",
	],
	[
		"has methods that suspend",
		"return class { async open() { await key; } *each() { yield key; } static async *all() { yield await key; } };",
	],
	[
		"computes keys",
		"return class { [key]() {} get [key + 1]() { return 1; } static [key + 2]() {} [key + 3] = 1; static [key + 4] = 2; };",
	],
	[
		"computes a key that captures its name",
		"class Box { [note(() => Box)]() {} } return Box;",
	],
	[
		"names members with words and literals",
		"return class { get; set; static; async = 1; static async; static static() {} 'a b' = 2; 3 = key; 'constructor'() {} };",
	],
	[
		"reads its own name",
		"class Box { a = Box; static b = Box; static { note(Box); } c() { return Box; } constructor() { this.d = Box; } } return Box;",
	],
	["assigns its own name", "class Box { open() { Box = 1; } } return Box;"],
	[
		"is assigned after its declaration",
		"class Box { open() { return Box; } } Box = 1; return Box;",
	],
	[
		"is made in a loop",
		"for (let i = 0; i < 3; i++) { class Box { open() { return i; } } note(Box); }",
	],
	[
		"uses a function that is declared beside it",
		"function read() { return key; } class Box { open() { return read(); } } return Box;",
	],
	[
		"takes its name from where it is",
		"let a = class {}; a = class {}; const { b = class {}, c: [d = class {}] } = key; return { e: class {}, [key]: class { static f = this.name; }, a, b, d };",
	],
	[
		"creates a global after its keys",
		"extra = 1; class Box extends (extra = 2, Crate) { [extra = 3]() {} }",
	],
	["is strict", "return class { open() { return this; } static { unknown = key; } };"],
] as const;

const FIELDS = [
	[
		"runs its fields before its constructor",
		"a = 1; b; constructor() { this.c = this.a; }",
	],
	["has fields without a constructor", "a = this.b; ['c'] = () => this;"],
	["has static fields", "static a = this; static b; static c = () => this.a;"],
	[
		"names functions and classes after their fields",
		"a = function () {}; 'b c' = class {}; #d = () => {}; static e = () => {}; static #f = class {}; [key] = () => {}; [key + 1] = class {}; [key + 2] = class Tin {}; g = (0, () => {});",
	],
	[
		"has classes in its fields",
		"a = class { b = 1; c = () => this.b; }; d = class { static e = this; };",
	],
	[
		"reads new.target in its fields",
		"a = new.target; b = () => new.target; static c = new.target; d = new.target();",
	],
	[
		"has blocks with variables",
		"static { var a, b; { var a; const c = () => a; c(); } function d() { return b; } d(); }",
	],
	[
		"has blocks that replace their functions",
		"static { let a = 1; function b() { b = a; a = 2; } b(); }",
	],
	[
		"has blocks with loops and jumps",
		"static { const x = 2; for (const y of key) { if (y) break; note(() => x); } o: for (;;) { break o; } }",
	],
	[
		"has blocks that catch",
		"static { try { note(); } catch { this.a = 1; } finally { this.b = 2; } }",
	],
	[
		"has blocks between its fields",
		"static a = 1; static { this.b = this.a; } static c = this.b;",
	],
] as const;

const PRIVATE = [
	[
		"reads and writes fields",
		"#a = 1; get() { return this.#a; } set(o) { o.#a = o; o.#a += 1; o.#a ??= 2; }",
	],
	["updates fields", "#a; run(o) { return [o.#a++, --this.#a]; }"],
	[
		"assigns fields in patterns",
		"#a; #b = this.#a; run(o) { [o.#a, this.#b] = o; ({ x: this.#a } = o); }",
	],
	[
		"reads fields through optional chains",
		"#a; run(o) { return o?.#a + o?.x.#a.y + this?.#a?.(); }",
	],
	[
		"tests for members",
		"#a; #b() {} static #c() {} static run(o) { return [#a in o, #b in o, #c in o].join(); }",
	],
	[
		"calls methods",
		"#a() {} run(o) { this.#a(); o.#a(1).b(); o?.#a(); (o?.#a)(); this.#a.call(o); }",
	],
	["tags templates with methods", "#a() {} run() { return this.#a`x`; }"],
	["writes to a method", "#a() {} run(o) { o.#a = 1; }"],
	[
		"has accessors",
		"get #a() { return 1; } set #a(to) {} run(o) { o.#a += 1; return o.#a; }",
	],
	[
		"has only one accessor of a name",
		"get #a() { return 1; } set #b(to) {} run(o) { o.#a = o.#b; }",
	],
	[
		"has static members",
		"static #a = 1; static #b() { return this; } static c = this.#b(); static d() { return Box.#a; }",
	],
	[
		"has methods that suspend",
		"async #a() {} static async *#b() {} *#c() { yield* this.#a(); }",
	],
	["uses a name in its keys", "#a; #b() {} [note(() => key.#b)] = 1; [key.#a] = 2;"],
	[
		"shares its names with classes in it",
		"#a = 1; run() { return class { #b = 2; #a = 3; run(o) { return o.#a + o.#b; } }; }",
	],
	[
		"shares its names with fields in it",
		"#a = 1; b = class { #c = key.#a; d = () => this.#c; };",
	],
	[
		"iterates and spreads fields",
		"#a; run() { for (const b of this.#a) note(b); return note(...this.#a, [...this.#a]); }",
	],
] as const;

const DERIVED = [
	["calls the constructor of its parent", "constructor(a) { super(a); this.a = a; }"],
	[
		"spreads arguments",
		"constructor(a, b) { super(...a, b); super(b, ...a); super(...a); super(...a, ...b); }",
	],
	[
		"spreads literal arrays",
		"constructor(a) { super(...[1]); super(1, ...[a, ...a]); super(...[1], a); super(...[]); }",
	],
	["passes on what it was made with", "a = 1;"],
	[
		"calls super in arrow functions",
		"a = 1; constructor() { const call = () => super(); call(); note(() => this); }",
	],
	[
		"calls super on some paths",
		"a = 1; constructor(b) { if (b) super(1); else super(2); return b; }",
	],
	[
		"calls super in a protected region",
		"a = this.b; constructor() { try { super(); } catch (e) { return e; } finally { note(); } }",
	],
	[
		"calls super in a default and a key",
		"constructor(a = super()) { class Tin { [super()]() {} } return a; }",
	],
	[
		"reads this before and after super",
		"constructor() { note(this); super(this, new.target, super[key]); note(this); }",
	],
	[
		"reads what super gives",
		"constructor(a) { super()[a] += 1; super().b++; a[super()] -= 1; super()(); }",
	],
	[
		"destructures and passes on its receiver",
		"constructor() { super(); const [a] = this; other = this; this(a); }",
	],
	["returns an object", "constructor() { super(); return {}; }"],
	[
		"uses members of its parent",
		"run() { super.run(this); super[key](); return super.a + super[key].b; } get a() { return super.a; } set a(to) { super.a = to; }",
	],
	[
		"updates members of its parent",
		"run() { super.a += 1; super[key]++; super.b ??= key; super[1] ||= 2; [super.c] = key; delete super.d; delete super[key]; }",
	],
	[
		"uses members of its parent in fields",
		"a = super.b; c = () => super.d(); static e = super.f; static { super.g = 1; }",
	],
	[
		"uses members of its parent in functions that suspend",
		"async run() { await super.run(); } *each() { yield* super.each(); } async *all() { yield () => super.all(); }",
	],
	["tags templates with members of its parent", "run() { return super.run`x`; }"],
	[
		"calls members of its parent optionally",
		"run() { return super.run?.(1) ?? super.a?.b; }",
	],
] as const;

test.for([
	...CLASSES.map(([name, body]) => [name, body] as const),
	...[...FIELDS, ...PRIVATE].map(
		([name, body]) => [name, `class Box { ${body} } return Box;`] as const,
	),
	...DERIVED.map(
		([name, body]) => [name, `class Box extends Crate { ${body} } return Box;`] as const,
	),
])("a class that %s", ([, body]) => {
	const source = `function make(Crate, key, note) { ${body} } make();`;
	for (const goal of ["module", "sloppy"] as const)
		expect(moduleDifference(source, goal)).toBeUndefined();
});

test.for([
	[
		"an exported class that reads its name",
		"export class Box { open() { return Box; } }",
	],
	[
		"a class that is exported later",
		"class Box { open() { return Box; } } export { Box as Tin };",
	],
	[
		"a default class with a name",
		"export default class Box { static made = new Box(); }",
	],
	["a default class without one", "export default class { static title = this.name; }"],
	[
		"a derived class",
		"export class Box extends Array { constructor() { super(); this.a = 1; } }",
	],
	[
		"a block with the name of a class",
		"export class Box {} { const Box = {}; note(() => Box); }",
	],
	["a class with new.target in a field", "export class Box { a = new.target; }"],
	[
		"a label called arguments in a static block",
		"class Box { static { arguments: for (;;) break arguments; } }",
	],
] as const)("a module has %s", ([, source]) => {
	expect(moduleDifference(source)).toBeUndefined();
});

/** Classes with code that runs a direct `eval`, which can use all that there is around it. */
const EVALS = [
	["a method, for its private names", "#a = 1; #b() {} run() { return eval(key); }"],
	["an accessor", "get #a() { return 1; } set #a(to) {} get b() { return eval(key); }"],
	["an arrow function", "static #a() {} run() { return () => () => eval(key); }"],
	[
		"a method of a class in it",
		"#a; run() { return class { #a; #b; b() { eval(key); } }; }",
	],
	["a method that suspends", "async a() { await eval(key); } *b() { yield eval(key); }"],
	["a key", "#a() {} [eval(key)] = 1; run() { return this.#a(); }"],
	["what a class in it extends", "#a() {} b = class extends eval(key) { #c() {} };"],
	["a constructor", "a = 1; #b() {} constructor(c) { const d = 1; eval(key); }"],
	["a constructor after its super", "a = 1; constructor(c) { super(c); eval(key); }"],
	["an arrow function in a constructor", "a = 1; constructor() { (() => eval(key))(); }"],
	["the default of a parameter of a constructor", "a = 1; constructor(b = eval(key)) {}"],
	["two places in a constructor", "a = () => 1; constructor() { eval(key); eval(key); }"],
	["the value of a field", "a = eval(key); constructor(b) { const c = b; super(c); }"],
	["a field that an eval creates", "a = eval(key); constructor() { eval(key); }"],
	["a function in a field", "a = () => eval(key); b = function () { eval(key); };"],
	["a static field", "static a = eval(key); static b = () => eval(key);"],
	[
		"a static block",
		"static #a; static { let b = 1; var c = 2; eval(key); function d() { eval(key); } }",
	],
] as const;

test.for(EVALS)("a class with a direct eval in %s", ([, body]) => {
	for (const source of [
		`function make(Crate, key) { class Box extends Crate { ${body} } return Box; } make();`,
		`function make(Crate, key) { return class extends Crate { ${body} }; } make();`,
	])
		for (const goal of ["module", "sloppy"] as const)
			expect(
				moduleDifference(source, goal, "shelf.js", { evalPolicy: true }),
			).toBeUndefined();
});

test("a static block in the default of a parameter declares names of its own", () => {
	const source = `
		function make(Box = class {
			static { var [a] = note; const { b } = a; for (const [c] of b) note(c); }
		}) { return Box; }
		make();`;
	expect(moduleDifference(source)).toBeUndefined();
});

test("a class is strict in the middle of code with names that change", () => {
	const source = `
		function make(crate) {
			with (crate) {
				a = 1;
				class Box { static { a = 2; eval(b); } static c = (a = 3); }
				a = 4;
			}
		}`;
	expect(
		moduleDifference(source, "sloppy", "shelf.js", { evalPolicy: true }),
	).toBeUndefined();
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
	["reads a member of the parent", IN_METHOD, "super.open; () => super[key]"],
	["calls one", IN_METHOD, "super.open(1); super.open?.(...list)"],
	["assigns one", IN_METHOD, "super.a = 1; super.a++; super[key] ||= 2"],
	[
		"has a method with a parent of its own",
		IN_METHOD,
		"({ m() { super.a; } }).m(super.b)",
	],
	["runs eval for a member of the parent", IN_METHOD, "eval(key); () => eval(key)"],
	["calls the parent", IN_CONSTRUCTOR, "super(1); super(...list); super(1, ...list, 2)"],
	[
		"calls the parent in an arrow function",
		IN_CONSTRUCTOR,
		"() => { super(); return this; }",
	],
	["calls the parent with a member of it", IN_CONSTRUCTOR, "super(super.a).b; this"],
	["runs eval for a call of the parent", IN_CONSTRUCTOR, "eval(key); () => eval(key)"],
	["reads a private field", IN_CLASS, "this.#size; () => list?.#size; #size in list"],
	["assigns a private field", IN_CLASS, "this.#size = 1; list.#size++"],
	["uses a private method", IN_CLASS, "this.#grow(1); list.#grow; list.#grow = 1"],
	["uses private accessors", IN_CLASS, "this.#area += list.#area"],
	["runs eval for a private name", IN_CLASS, "eval(key); () => eval(key)"],
	[
		"has a class that hides a private name",
		IN_CLASS,
		"(class { #grow() {} run() { return this.#grow() + this.#size; } })",
	],
	[
		"has a class that uses private names in a key",
		IN_CLASS,
		"(class { [key.#size] = #area in key; })",
	],
] as const)("the code of a direct eval that %s", ([, layout, source]) => {
	for (const strict of [false, true])
		expect(
			moduleDifference(source, strict ? "strict" : "sloppy", "eval.js", {
				evalPolicy: true,
				evalCode: { ...layout, strict },
			}),
		).toBeUndefined();
});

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
	expect([...made.names[PositionName.called].values()]).toEqual(["(delete (intermediate value))"]);
});

// The control numbers the names in a field value first, where the first `super()` runs the fields.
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
	[
		"fields with modifiers and types",
		"private readonly a: number = 1; static b?: string; public c!: Item;",
	],
	["fields without a value", "a: number\n b\n #c: string"],
	[
		"declared and abstract members",
		"declare a: string; abstract b(): void; [key: string]: unknown; run() {}",
	],
	["overloads", "run(): void; run(a: number): number; run(a?: number) { return a; }"],
	[
		"methods with type parameters and a receiver",
		"run<T>(this: Box, a?: T, ...b: Array<T>): T { return a as T; }",
	],
	[
		"accessors with types",
		"get a(): number { return 1; } set a(to: number) {} static async *b(): Each<number> {}",
	],
	["the type of a field called get", "get: number\n run() {}"],
	[
		"assertions at the end of a field",
		"a = item as Item\n static b = item!\n ['c'] = item satisfies Item",
	],
] as const)("a TypeScript class erases %s", ([, body]) => {
	const source = `export abstract class Box<T> extends Crate<T> implements Item { ${body} }`;
	expect(moduleDifference(source, "module", "shelf.ts")).toBeUndefined();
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
