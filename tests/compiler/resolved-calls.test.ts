import { describe, expect, test, vi } from "vitest";
import { FamilyAnalysis } from "../../src/compiler/analysis.ts";
import { isGuardedCall, Op } from "../../src/compiler/ir.ts";
import { ANY, Type } from "../../src/compiler/value-types.ts";
import { analyzeProgram, planUse as planUseOf } from "./program.ts";

/**
 * Item C: which function a call reaches and what its callers may assume about the
 * result. Each case compiles whole modules and reads the linked plan of `use`, which
 * every output lowers.
 */

/** The helpers here are small enough to copy, and the subject is the call that is left. */
const planUse = (files: Parameters<typeof planUseOf>[0]) =>
	planUseOf(files, { keepCalls: true, limits: "apart" });

type Files = Parameters<typeof planUse>[0];

/** The symbols of the functions `use` calls directly, guarded or not. */
function directCallees({ ir, callees }: ReturnType<typeof planUse>): Array<string> {
	return [...ir.op].flatMap((op, index) =>
		op === Op.Call || isGuardedCall(op) ? [callees[ir.a[index]!]!] : [],
	);
}

type Case = readonly [name: string, files: Files];

const reaches = (_: string, files: Files) => {
	const plan = planUse(files);
	expect(directCallees(plan)).toEqual([plan.symbolOf("target")]);
};
const staysDynamic = (_: string, files: Files) => {
	expect(directCallees(planUse(files))).toEqual([]);
};

describe("a CommonJS export with one source is called directly", () => {
	test.each<Case>([
		[
			"a member of a required module",
			{
				"main.cjs":
					'const parse = require("./parse.cjs"); exports.use = function use(s) { return parse.read(s) }',
				"parse.cjs": "exports.read = function target(s) { return s }",
			},
		],
		[
			"the same without a binding, through module.exports and a declaration",
			{
				"main.cjs":
					'function use(text) { return require("./lexer.cjs").scan(text) }\nmodule.exports = use',
				"lexer.cjs":
					"module.exports.scan = target;\nfunction target(text) { return text }",
			},
		],
		[
			"a destructured export of an object that replaces module.exports",
			{
				"main.cjs":
					'const { read } = require("./parse.cjs"); exports.use = function use(s) { return read(s) }',
				"parse.cjs": "const target = (s) => s; module.exports = { read: target }",
			},
		],
		[
			"a function that is the module's exports",
			{
				"main.cjs":
					'var parse = require("./parse.cjs"); exports.use = function use(s) { return parse(s) }',
				"parse.cjs": "module.exports = target; function target(s) { return s }",
			},
		],
		[
			"an export another module passes on",
			{
				"main.cjs":
					'const parse = require("./index.cjs"); exports.use = function use(s) { return parse.read(s) }',
				"index.cjs": 'exports.read = require("./parse.cjs").read',
				"parse.cjs": "exports.read = function target(s) { return s }",
			},
		],
	])("%s", reaches);

	test.each<Case>([
		[
			"two functions stored under the name",
			{
				"main.cjs":
					'const parse = require("./parse.cjs"); exports.use = function use(s) { return parse.read(s) }',
				"parse.cjs":
					"exports.read = function first(s) { return s }; if (globalThis.x) exports.read = function second(s) { return 1 }",
			},
		],
		[
			"the name on an object that module.exports replaced",
			{
				"main.cjs":
					'const { read } = require("./parse.cjs"); exports.use = function use(s) { return read(s) }',
				"parse.cjs":
					"exports.read = function target(s) { return s }; module.exports = { other: 1 }",
			},
		],
		[
			"a class, which a call does not enter",
			{
				"main.cjs":
					'const parse = require("./parse.cjs"); exports.use = function use(s) { return parse.Read(s) }',
				"parse.cjs": "exports.Read = class Read {}",
			},
		],
	])("not with %s", staysDynamic);
});

describe("a function that puts another in its place needs no check where that is copied", () => {
	const isCertain = (source: string) =>
		!planUseOf({ "main.cjs": source }).ir.op.some(
			(op) => op === Op.IsCallee || op === Op.CallValue || isGuardedCall(op),
		);
	const use = "exports.use = function use(v) { return kindOf(v) };";

	test("but not if code gives its name to another one", () => {
		expect(
			isCertain(
				"exports.use = function use(v) { return target(v) }; exports.set = (f) => { target = f }; function target(v) { return [v] }",
			),
		).toBe(false);
	});

	/** `kindOf` puts `replacement` in its place on the first call, and then does `last`. */
	const replaced = (replacement: string, last = "kindOf(v)", rest = "") =>
		isCertain(
			`${use} function kindOf(v) { return kindOf = ${replacement}, ${last} } ${rest}`,
		);
	const target = "function target(v) { return typeof v }";

	test.each([
		["one function", target],
		[
			"the one of two that suits the built-ins",
			`typeof Symbol == "function" && typeof Symbol.iterator == "symbol" ? ${target} : function (v) { return v && v.constructor === Symbol ? "symbol" : typeof v }`,
		],
	])("when its first call puts %s in its place", (_, replacement) => {
		expect(replaced(replacement)).toBe(true);
	});

	test.each([
		["something else has it as a value", target, "kindOf(v)", "exports.kindOf = kindOf;"],
		[
			"something constructs it",
			target,
			"kindOf(v)",
			"exports.make = () => new kindOf(1);",
		],
		[
			"other code gives it a value too",
			target,
			"kindOf(v)",
			"exports.reset = () => { kindOf = String };",
		],
		["the first call does more", target, "exports.count++, kindOf(v)", ""],
		["the first call passes on something else", target, "kindOf(v + 1)", ""],
		["the first call gives another answer", target, "1", ""],
		["the new one has effects", "function target(v) { return v.kind }", "kindOf(v)", ""],
		[
			"the new one tells how it is called",
			"function target(v) { return this }",
			"kindOf(v)",
			"",
		],
		[
			"the new one has a variable of the first call",
			"function target() { return typeof v }",
			"kindOf(v)",
			"",
		],
		[
			"the new one takes more arguments",
			"function target(v, w) { return typeof w }",
			"kindOf(v)",
			"",
		],
	])("but not if %s", (_, replacement, last, rest) => {
		expect(replaced(replacement, last, rest)).toBe(false);
	});

	test("but not if the first call has effects and the new one takes nothing", () => {
		expect(
			isCertain(
				`${use} function kindOf() { exports.count++; return kindOf = function target() { return 1 }, kindOf() }`,
			),
		).toBe(false);
	});
});

describe("a guard expects a method where the program stores it", () => {
	/** Per method that `use` compares one with: whether the receiver itself has it. */
	const places = (source: string) => {
		const { ir } = planUse({ "main.js": source });
		return ir.op.reduce<Array<boolean>>((found, op, index) => {
			if (op !== Op.GuardedCallMethod) return found;
			const callee = ir.callees[ir.a[index]!]!;
			return [...found, callee.kind === "symbol" && callee.own === true];
		}, []);
	};
	const use = "export function use(o, i) { return o.run(i) }";
	test.each([
		[
			"an object literal",
			`export const a = { k: 1, run(i) { return this.k + i } }; ${use}`,
		],
		[
			"an object, by an assignment",
			`export const a = { k: 1 }; a.run = function (i) { return this.k + i }; ${use}`,
		],
		["a class itself", `export class A { static run(i) { return i + 1 } } ${use}`],
	])("%s", (_, source) => expect(places(source)).toEqual([true]));
	test.each([
		["the prototype of a class", `export class A { run(i) { return i + 1 } } ${use}`],
		[
			"the prototype of a function",
			`export function A() {} A.prototype.run = function (i) { return i + 1 }; ${use}`,
		],
		[
			"an object that is the prototype of a function",
			`export function A() {} A.prototype = { run(i) { return i + 1 } }; ${use}`,
		],
	])("%s", (_, source) => expect(places(source)).toEqual([false]));
});

describe("a method of the one class a receiver can have is called directly", () => {
	test.each<Case>([
		[
			"an instance in a module binding",
			{
				"main.js":
					"class Store { target(i) { return i } } const store = new Store(); export function use(i) { return store.target(i) }",
			},
		],
		[
			"an instance of an imported class, in a field",
			{
				"main.js":
					'import { Tokens } from "./tokens.js"; class Lexer { constructor() { this.tokens = new Tokens() } use(at) { return this.tokens.target(at) } } export const lexer = new Lexer()',
				"tokens.js": "export class Tokens { target(at) { return at } }",
			},
		],
		[
			"a field that an option may have filled",
			{
				"main.js":
					"class Tokenizer { target(s) { return s } } export class Lexer { constructor(o) { this.o = o; o.t = o.t || new Tokenizer(); this.t = o.t } use(s) { return this.t.target(s) } }",
			},
		],
		[
			"another method of the same object",
			{
				"main.js":
					"export class Store { target(i) { return i } use(i) { return this.target(i) } }",
			},
		],
		[
			"an inherited method",
			{
				"main.js":
					"class Base { target(i) { return i } } export class Store extends Base { use(i) { return this.target(i) } }",
			},
		],
		[
			"a static method",
			{
				"main.js":
					"class Store { static target(i) { return i } } export function use(i) { return Store.target(i) }",
			},
		],
		[
			"a method stored on a constructor's prototype",
			{
				"main.js":
					"function Store() {} Store.prototype.target = function target(i) { return i }; const store = new Store(); export function use(i) { return store.target(i) }",
			},
		],
		[
			"the only method of the name, whatever the receiver is",
			{
				"main.js":
					"export class Store { target(i) { return i } } export function use(store, i) { return store.target(i) }",
			},
		],
	])("%s", reaches);

	test("a private method", () => {
		const plan = planUse({
			"main.js":
				"export class Store { #target(i) { return i } use(i) { return this.#target(i) } }",
		});
		expect(directCallees(plan)).toEqual([plan.symbolOf("#target")]);
	});

	test.each<Case>([
		[
			"instances of two classes",
			{
				"main.js":
					"class A { read(i) { return i } } class B { read(i) { return 1 } } let store = new A(); export function swap() { store = new B() } export function use(i) { return store.read(i) }",
			},
		],
		[
			"a getter under the name",
			{
				"main.js":
					"class Store { get read() { return (i) => i } } const store = new Store(); export function use(i) { return store.read(i) }",
			},
		],
	])("not with %s", staysDynamic);
});

describe("a function that a value leads to on its way through other modules", () => {
	test.each<Case>([
		[
			"an export passed on by a getter",
			{
				"main.cjs":
					'const kinds = require("./index.cjs"); exports.use = function use(s) { return kinds.read(s) }',
				"index.cjs":
					'const inner = require("./parse.cjs"); Object.defineProperty(exports, "read", { enumerable: true, get: function () { return inner.read } })',
				"parse.cjs": "exports.read = function target(s) { return s }",
			},
		],
		[
			"a getter of an object literal",
			{
				"main.js":
					"function target(s) { return s } const all = { get read() { return target } }; export function use(s) { const { read } = all; return read(s) }",
			},
		],
		[
			"a closure that a function returns",
			{
				"main.js":
					'import { matcher } from "./matcher.js"; const match = matcher("a"); export function use(s) { return match(s) }',
				"matcher.js":
					"export function matcher(p) { return function target(s) { return s === p } }",
			},
		],
		[
			"a method of an object that a function returns",
			{
				"main.js":
					'import { reader } from "./reader.js"; const { read } = reader("a"); export function use(s) { return read(s) }',
				"reader.js":
					"export function reader(p) { return { read: function target(s) { return s === p } } }",
			},
		],
		[
			"a method of another module's class, by its name alone",
			{
				"main.js":
					'import { Reader } from "./reader.js"; export const make = () => new Reader(); export function use(reader, s) { return reader.read(s) }',
				"reader.js":
					"export class Reader { count = 0; read(s) { return target(this, s) } } function target(r, s) { r.count += s.length; return [r, s, r.count, s.a, s.b, s.c, s.d, s.e, s.f] }",
			},
		],
	])("%s", (_, files) => {
		expect(directCallees(planUse(files))).toHaveLength(1);
	});

	test("not by a name that many modules have a function under", () => {
		const names = Array.from({ length: 9 }, (_, at) => `m${at}`);
		const files = Object.fromEntries(
			names.map((name) => [
				`${name}.js`,
				`export class ${name} { read(s) { return "${name}" + s } }`,
			]),
		);
		const plan = planUse({
			"main.js": `${names.map((name) => `export * from "./${name}.js";`).join(" ")} export function use(reader, s) { return reader.read(s) }`,
			...files,
		});
		expect(directCallees(plan)).toEqual([]);
	});
});

describe("a call that can reach several functions", () => {
	/** The functions `use` calls directly when each is too long to copy, and its other calls. */
	const reached = (files: Files) => {
		const plan = planUseOf(files, { limits: "apart" });
		const others = [...plan.ir.op].filter(
			(op) => op === Op.CallMethod || op === Op.CallValue,
		);
		return { direct: directCallees(plan), others: others.length, ...plan };
	};
	const long = (name: string) =>
		`(i) { if (i > 9) return this.${name}(i - 1); return [${Array.from({ length: 40 }, (_, at) => `i.f${at}`).join(", ")}] }`;

	test.each<Case>([
		[
			"methods of the classes that its receiver can be of",
			{
				"main.js": `class A { read${long("read")} } class B { read${long("read")} } let store = new A(); export function swap() { store = new B() } export function use(i) { return store.read(i) }`,
			},
		],
		[
			"exports stored under one name",
			{
				"main.cjs":
					'const parse = require("./parse.cjs"); exports.use = function use(s) { return parse.read(s) }',
				"parse.cjs": `exports.read = function first${long("a")}; if (globalThis.x) exports.read = function second${long("b")}`,
			},
		],
		[
			"methods of object literals, by their name alone",
			{
				"main.js": `export const make = (n) => n ? { read${long("a")} } : { read${long("b")} }; export function use(store, i) { return store.read(i) }`,
			},
		],
	])("calls each of the %s", (_, files) => {
		const { direct, others } = reached(files);
		expect(new Set(direct).size).toBe(2);
		expect(others).toBe(0);
	});

	test("stays one call when a built-in has the name", () => {
		const { direct, others } = reached({
			"main.js":
				"export class Store { push(i) { return i } } export function use(store, i) { return store.push(i) }",
		});
		expect(direct).toEqual([]);
		expect(others).toBe(1);
	});
});

/** The types of the values that each `+` of `use` adds, in the order of its code. */
function allAddedTypes({ ir }: ReturnType<typeof planUse>, speculate = false) {
	const analysis = FamilyAnalysis.begin(ir, "arm64");
	const types = speculate ? analysis.speculativeTypes : analysis.types;
	/** The type of a value before a test for Numbers, which says nothing about what made it. */
	const typeOf = (value: number) =>
		types[ir.op[value] === Op.GuessNumber ? ir.a[value]! : value]!;
	const added = [...ir.op].flatMap((op, index) =>
		op === Op.Add ? [[typeOf(ir.a[index]!), typeOf(ir.b[index]!)] as const] : [],
	);
	analysis.finish();
	return added;
}

const addedTypes = (plan: ReturnType<typeof planUse>, speculate = false) =>
	allAddedTypes(plan, speculate)[0]!;

const program = (...source: ReadonlyArray<string>): Files => ({
	"main.js": source.join("\n"),
});

describe("a returned private call gives its caller the callee's kinds", () => {
	test("a private method that passes on another private method's result", () => {
		const plan = planUse(
			program(`export class Meter {
				#make() { return 4 }
				#pass() { return this.#make() }
				use() { return this.#pass() + 1 }
			}`),
		);
		expect(directCallees(plan)).toEqual([plan.symbolOf("#pass")]);
		expect(addedTypes(plan)).toEqual([Type.number, Type.number]);
	});

	test("a private getter that passes on another private getter's result", () => {
		const plan = planUse(
			program(`export class Meter {
				get #make() { return "meter" }
				get #pass() { return this.#make }
				use() { return this.#pass + 1 }
			}`),
		);
		expect(addedTypes(plan)).toEqual([Type.string, Type.number]);
	});

	test("a public method lookup can reach an override", () => {
		const plan = planUse(
			program(`export class Meter {
				make() { return 4 }
				#pass() { return this.make() }
				use() { return this.#pass() + 1 }
			}`),
		);
		expect(addedTypes(plan, true)).toEqual([ANY, Type.number]);
	});

	test("a new path that returns a parameter widens the caller's answer", () => {
		const plan = (edit: string) =>
			planUse(
				program(`export class Meter {
					#make(input) { ${edit} return 4 }
					#pass(input) { return this.#make(input) }
					use(input) { return this.#pass(input) + 1 }
				}`),
			);
		expect(addedTypes(plan(""))).toEqual([Type.number, Type.number]);
		expect(addedTypes(plan("if (input) return input;"), true)).toEqual([
			ANY,
			Type.number,
		]);
	});
});

describe("a call result used before it is returned keeps its kinds", () => {
	test("a getter can change a field of the object", () => {
		const plan = planUse(
			program(
				`class Ticket {
					end = 4;
					get seen() { this.end = "changed"; return true }
				}
				function make() { return new Ticket() }
				function pass() { const ticket = make(); ticket.seen; return ticket }
				export function use() { return [pass() + 1, pass().end + 1] }`,
			),
		);
		expect(allAddedTypes(plan, true)).toEqual([
			[Type.object, Type.number],
			[ANY, Type.number],
		]);
	});

	test("a loop reads a phi of call results and returns it", () => {
		const plan = planUse(
			program(
				`function make(end) { return { end: end | 0 } }
				function pass(again) {
					let ticket = make(4);
					while (again()) {
						if (ticket.seen) break;
						ticket = make(5);
					}
					return ticket;
				}
				export function use(again) { return [pass(again) + 1, pass(again).end + 1] }`,
			),
		);
		expect(allAddedTypes(plan, true)).toEqual([
			[Type.object, Type.number],
			[ANY, Type.number],
		]);
	});

	test("a read call on one path prevents a record return contract", () => {
		const files = new Map([
			[
				"main.js",
				`function make() { return { end: 4 } }
				export function pass(flag) {
					if (flag) return { end: 5 };
					const ticket = make();
					ticket.seen;
					return ticket;
				}`,
			],
		]);
		const { outline } = analyzeProgram(files, "main.js").get("main.js")!;
		const result = outline.families.find(({ name }) => name === "pass")!.calls?.result;
		expect(result?.reads).toHaveLength(1);
		expect(result?.record).toBeUndefined();
	});

	test.each([
		["parameter", ""],
		["choice", "make = flag ? () => ({ end: 4 }) : () => 4;"],
	])("a call through a %s has unrestricted kinds", (_, select) => {
		const plan = planUse(
			program(
				`function pass(make, flag) { ${select} const r = make(); r.seen; return r }
				export function use(make, flag) { return pass(make, flag) + 1 }`,
			),
		);
		expect(addedTypes(plan, true)).toEqual([ANY, Type.number]);
	});

	test("a bare return adds undefined to the kinds of the read result", () => {
		const plan = planUse(
			program(
				`function make() { return { end: 4 } }
				function pass(flag) { if (!flag) return; const r = make(); r.seen; return r }
				export function use(flag) { return pass(flag) + 1 }`,
			),
		);
		expect(addedTypes(plan)).toEqual([Type.undefined | Type.object, Type.number]);
	});

	test.each([
		["construction", "function Ticket() { return 7 }", "new Ticket()"],
		["generator", "function* Ticket() { yield 4; return 7 }", "Ticket()"],
		["async function", "async function Ticket() { return 7 }", "Ticket()"],
	])("a %s gives its object even when the body returns a number", (_, make, call) => {
		const plan = planUse(
			program(
				make,
				`function make() { return ${call} }
				function pass() { const r = make(); r.seen; return r }
				export function use() { return pass() + 1 }`,
			),
		);
		expect(addedTypes(plan)).toEqual([Type.object, Type.number]);
	});

	test.each([
		["recursion", "function pass() { const r = pass(); r.seen; return r }"],
		[
			"a cycle of read and unread edges",
			"function pass() { const r = other(); r.seen; return r } function other() { return pass() }",
		],
	])("%s with no base result supplies no kind", (_, declarations) => {
		const plan = planUse(
			program(declarations, "export function use() { return pass() + 1 }"),
		);
		expect(addedTypes(plan, true)).toEqual([ANY, Type.number]);
	});

	test("a chain of read results is followed within the result limit", () => {
		const chain = (steps: number) =>
			program(
				"function f0() { return { end: 4 } }",
				...Array.from(
					{ length: steps },
					(_, at) => `function f${at + 1}() { const r = f${at}(); r.seen; return r }`,
				),
				`export function use() { return f${steps}() + 1 }`,
			);
		expect(addedTypes(planUse(chain(5)))).toEqual([Type.object, Type.number]);
		expect(addedTypes(planUse(chain(20)), true)).toEqual([ANY, Type.number]);
	});
});

describe("a caller adds Numbers only when every return or writer makes one", () => {
	test.each<Case>([
		[
			"a result",
			program(
				"function size(s) { return s.length | 0 }",
				"export function use(s) { return size(s) + 1 }",
			),
		],
		[
			"a result from another module, passed on and recursive",
			{
				"main.js":
					'import { size } from "./size.js"; export function use(s) { return size(s) + 1 }',
				"size.js":
					"const count = (n) => { return n > 0 ? size(n - 1) : 0 }; export function size(n) { if (n > 9) return down(n); return 2 } function down(n) { return n > 5 ? down(n - 1) : 3 }",
			},
		],
		[
			"a result of an imported function, passed on under another name",
			{
				"main.js":
					'import { size as measure } from "./size.js"; export function use(s) { return measure(s) + 1 }',
				"size.js":
					'import { count } from "./count.js"; export function size(s) { return s ? count(s) : 0 }',
				"count.js": "export const count = (s) => s.length | 0",
			},
		],
		[
			"a field of a returned literal",
			program(
				"function token(s) { return { kind: s, end: s.length | 0 } }",
				"export function use(s) { return token(s).end + 1 }",
			),
		],
		[
			"a field that every constructed instance declares",
			program(
				"class Token { end = 0; constructor(kind, end) { this.end = end | 0 } }",
				"function token(s) { return new Token(s, s.length) }",
				"export function use(s) { return token(s).end + 1 }",
			),
		],
		[
			"a field after a read of another the object defines",
			program(
				'class Token { end = 1; kind = "a" } function token() { return new Token() }',
				"export function use() { const t = token(); t.kind; return t.end + 1 }",
			),
		],
		[
			"a field that a pattern binds from an imported function's result",
			{
				"main.js":
					'import { token } from "./token.js"; export function use(s) { const { end } = token(s); return end + 1 }',
				"token.js":
					"export function token(s) { return { kind: s(s), end: s.length | 0 } }",
			},
		],
		[
			"a field of two classes",
			program(
				"class A { end = 0 } class B { end = 1; kind = 2 }",
				"function token(s) { return s ? new A() : new B() }",
				"export function use(s) { return token(s).end + 1 }",
			),
		],
	])("%s", (_, files) => {
		expect(addedTypes(planUse(files))).toEqual([Type.number, Type.number]);
	});

	test.each<Case>([
		[
			"a second return of a string",
			program(
				'function size(s) { return s ? s.length | 0 : "none" }',
				"export function use(s) { return size(s) + 1 }",
			),
		],
		[
			"a passed on import that its module assigns again",
			{
				"main.js":
					'import { size } from "./size.js"; export function use(s) { return size(s) + 1 }',
				"size.js":
					'import { count } from "./count.js"; export function size(s) { return count(s) }',
				"count.js":
					'export let count = (s) => s.length | 0; export function swap() { count = () => "none" }',
			},
		],
		[
			"a string writer next to the Number",
			program(
				'function token(s) { const t = { end: s.length | 0 }; if (!s) t.end = "none"; return t }',
				"export function use(s) { return token(s).end + 1 }",
			),
		],
		[
			"an object that escaped before it returned",
			program(
				"function token(s) { const t = { end: 1 }; s(t); return t }",
				"export function use(s) { return token(s).end + 1 }",
			),
		],
		[
			"an object the caller hands on",
			program(
				"function token() { return { end: 1 } }",
				"export function use(s) { const t = token(); s(t); return t.end + 1 }",
			),
		],
		[
			"a field after a read that runs a getter of the class",
			program(
				"class Token { end = 1; get next() { return 0 } } function token() { return new Token() }",
				"export function use() { const t = token(); t.next; return t.end + 1 }",
			),
		],
		[
			"a field next to a name the object may inherit a getter for",
			program(
				"function token() { return { end: 1 } }",
				"export function use() { const t = token(); return t.next ? 0 : t.end + 1 }",
			),
		],
		[
			"a field that an assignment creates, where a setter may be inherited",
			program(
				"class Token { constructor() { this.end = 1 } } function token() { return new Token() }",
				"export function use() { return token().end + 1 }",
			),
		],
		[
			"a second constructor that lacks the field",
			program(
				"class A { end = 0 } class B { kind = 2 }",
				"function token(s) { return s ? new A() : new B() }",
				"export function use(s) { return token(s).end + 1 }",
			),
		],
		[
			"a constructor that returns another object",
			program(
				'class Token { end = 0; constructor(s) { if (s) return { end: "none" } } }',
				"function token(s) { return new Token(s) }",
				"export function use(s) { return token(s).end + 1 }",
			),
		],
		[
			"a subclass that redefines the field",
			program(
				'class Base { end = 0 } class Token extends Base { end = "none" }',
				"function token() { return new Token() }",
				"export function use() { return token().end + 1 }",
			),
		],
		[
			"a class binding that is assigned",
			program(
				'class Token { end = 0 } export function swap() { Token = class { end = "none" } }',
				"function token() { return new Token() }",
				"export function use() { return token().end + 1 }",
			),
		],
	])("not with %s", (_, files) => {
		const [left] = addedTypes(planUse(files), true);
		expect(left & ~Type.number).not.toBe(0);
	});

	test.each<[order: string, body: string, numbers: ReadonlyArray<boolean>]>([
		[
			"before",
			"const a = token(), x = a.end + 1, b = token(); b.next; return [x, b.end + 1]",
			[true, false],
		],
		[
			"after",
			"const b = token(); b.next; const y = b.end + 1, a = token(); return [a.end + 1, y]",
			[true, false],
		],
	])(
		"a second call of the function keeps its Number %s one whose result runs a getter",
		(_, body, numbers) => {
			const plan = planUse({
				"main.js": `import { token } from "./token.js"; export function use() { ${body} }`,
				"token.js":
					"class Token { end = 1; get next() { return 0 } } export function token() { return new Token() }",
			});
			const { ir } = plan;
			const result = ir.a[ir.op.indexOf(Op.Return)]!;
			expect(ir.op[result]).toBe(Op.Array);
			const items = [
				...ir.operands.subarray(ir.b[result], ir.b[result]! + ir.c[result]!),
			];
			expect(items.map((item) => ir.op[item])).toEqual([Op.Add, Op.Add]);
			const analysis = FamilyAnalysis.begin(ir, "arm64");
			try {
				const types = analysis.speculativeTypes;
				expect(items.map((item) => types[ir.a[item]!] === Type.number)).toEqual(numbers);
			} finally {
				analysis.finish();
			}
		},
	);

	test("a guarded result is a Number only where the guard held", () => {
		const plan = planUse(
			program(
				"class Store { size() { return 4 } } const store = new Store();",
				"export function use() { return store.size() + 1 }",
			),
		);
		expect(addedTypes(plan, true)).toEqual([Type.number, Type.number]);
		expect(addedTypes(plan)[0] & ~Type.number).not.toBe(0);
	});
});

describe("following a call stops where names and functions multiply", () => {
	const each = (count: number, text: (at: number) => string) =>
		Array.from({ length: count }, (_, at) => text(at)).join("\n");

	/** Every level names the function of the level before it twice, with calls in between. */
	const aliased = (levels: number) =>
		program(
			`const target = () => 1; var f0 = target;
${each(levels, (at) => `var a${at} = f${at}; use(); var f${at + 1} = f${at}; use(); f${at + 1} = a${at}; use();`)}`,
			`export function use() { return f${levels}() }`,
		);

	test("names that reach one function on two paths at every level", () => {
		const near = planUse(aliased(3));
		expect(directCallees(near)).toEqual([near.symbolOf("target")]);
		expect(directCallees(planUse(aliased(200)))).toEqual([]);
	});

	test("a result that hundreds of functions pass on", () => {
		const passed = (functions: number) =>
			program(
				`const f0 = (s) => s.length | 0;
${each(functions, (at) => `const f${at + 1} = (s) => f${at}(s);`)}`,
				`export function use(s) { return f${functions}(s) + 1 }`,
			);
		expect(addedTypes(planUse(passed(5)), true)).toEqual([Type.number, Type.number]);
		const [left] = addedTypes(planUse(passed(300)), true);
		expect(left & ~Type.number).not.toBe(0);
	});
});

test("a call keeps the property read, its receiver and the order of its arguments", () => {
	const { ir } = planUse(
		program(
			"class Store { target(a, b) { return a } } const store = new Store();",
			"export function use(f) { return store.target(f(), f(1)) }",
		),
	);
	const call = ir.op.indexOf(Op.GuardedCallMethod);
	const [loaded, receiver, first, second] = ir.operands.subarray(
		ir.b[call],
		ir.b[call]! + ir.c[call]!,
	);
	expect(ir.op[loaded!]).toBe(Op.GetNamed);
	expect(ir.a[loaded!]).toBe(receiver);
	expect([receiver! < loaded!, loaded! < first!, first! < second!]).toEqual([
		true,
		true,
		true,
	]);
});

describe("calls are followed in proportion to their number", () => {
	const many = (count: number, one: (at: number) => string) =>
		Array.from({ length: count }, (_, at) => one(at)).join("\n");
	const shapes: ReadonlyArray<readonly [string, (count: number) => string]> = [
		[
			"from functions that share what they capture",
			(count) => `export function make(scale, out) {
	const helper = (x, at) => x * scale + at
	${many(count, (at) => `out.push((x) => helper(x, ${at}))`)}
}`,
		],
		[
			"to the methods of the classes that theirs extend",
			(count) => `export function make(Base) {
	${many(count, (at) => `class C${at} extends Base { run() { return super.run(${at}) } }`)}
}`,
		],
	];
	test.each(shapes)("%s", (_, source) => {
		const lookups = (count: number) => {
			const get = vi.spyOn(Map.prototype, "get");
			try {
				analyzeProgram(new Map([["main.js", source(count)]]), "main.js");
				return get.mock.calls.length;
			} finally {
				get.mockRestore();
			}
		};
		expect(lookups(400)).toBeLessThan(4.4 * lookups(100));
	});
});

test("a built-in function is called directly only with the arguments it needs", () => {
	const direct = [
		"Array.isArray(a)",
		"Array.isArray()",
		"Math.sqrt(a)",
		"Math.sqrt()",
		"Math.imul(a, 3, a)",
		"Math.imul(a)",
	].filter((call) =>
		planUse({
			"main.js": `function use(a) { return ${call} }\nconsole.log(use(2), use(3))\n`,
		}).ir.op.some((op) => op === Op.BuiltinCall || op === Op.MathCall),
	);
	expect(direct).toEqual(["Array.isArray(a)", "Math.sqrt(a)", "Math.imul(a, 3, a)"]);
});
