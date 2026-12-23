import { describe, expect, test } from "vitest";
import {
	analyzeModule,
	familyInputs,
	planFamily,
	solveProgram,
} from "../../src/compiler/compile.ts";
import type { AnalyzedModule } from "../../src/compiler/compile.ts";
import { familySymbol, resolveSpecifier } from "../../src/compiler/graph.ts";
import { indexPhis, isGuardedCall, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { inferTypes, Type } from "../../src/compiler/types.ts";
import { sha256 } from "./program.ts";

/**
 * Item C: which function a call reaches and what its callers may assume about the
 * result. Each case compiles whole modules and reads the linked plan of `use`, which
 * every output lowers.
 */

type Files = Readonly<Record<string, string>>;

/** Plans the function named `use` of the entry module, the first of `files`. */
function planUse(files: Files): {
	readonly ir: FamilyIr;
	readonly callees: ReadonlyArray<string>;
	/** The symbol of the only family of the program with this function name. */
	readonly symbolOf: (functionName: string) => string;
} {
	const [entry] = Object.keys(files);
	const modules = new Map<string, AnalyzedModule>();
	const pending = [entry!];
	const resolve = (importer: string, specifier: string) =>
		resolveSpecifier(importer, specifier.replace("\0require:", ""));
	for (const id of pending) {
		if (modules.has(id)) continue;
		const module = analyzeModule(id, id === entry ? "entry" : "dependency", files[id]!, {
			digest: sha256,
			...(id.endsWith(".cjs") ? { commonJS: [] } : {}),
		});
		modules.set(id, module);
		for (const { specifier } of module.outline.imports)
			pending.push(resolve(id, specifier)!);
	}
	const program = solveProgram(
		entry!,
		new Map([...modules].map(([id, { outline }]) => [id, outline])),
		resolve,
	);
	expect(program.diagnostics).toEqual([]);
	const families = [...modules.values()].flatMap((module) =>
		module.outline.families.map((summary) => ({ module, summary })),
	);
	const named = (name: string) => {
		const found = families.filter(
			({ module, summary }) => module.family(summary.name).functionName === name,
		);
		expect(found, `families named ${name}`).toHaveLength(1);
		return found[0]!;
	};
	const { module, summary } = named("use");
	const { ir, callees } = planFamily(
		module,
		summary.name,
		familyInputs(program, module.outline, summary),
	);
	return {
		ir,
		callees,
		symbolOf: (name) => {
			const found = named(name);
			const { id, role } = found.module.outline;
			return familySymbol(id, role, found.summary.name);
		},
	};
}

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
					'const parse = require("./parse.cjs"); exports.use = function use(s) { return parse.read(s) }',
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
			"only the method's name to go by",
			{
				"main.js":
					"export class Store { read(i) { return i } } export function use(store, i) { return store.read(i) }",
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

/** The types of the values of `use` that its first `+` adds. */
function addedTypes({ ir }: ReturnType<typeof planUse>, speculate = false) {
	const types = inferTypes(ir, indexPhis(ir), speculate);
	const add = ir.op.indexOf(Op.Add);
	return [types[ir.a[add]!], types[ir.b[add]!]];
}

const program = (...source: ReadonlyArray<string>): Files => ({
	"main.js": source.join("\n"),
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
		expect(left! & ~Type.number).not.toBe(0);
	});

	test("a guarded result is a Number only where the guard held", () => {
		const plan = planUse(
			program(
				"class Store { size() { return 4 } } const store = new Store();",
				"export function use() { return store.size() + 1 }",
			),
		);
		expect(addedTypes(plan, true)).toEqual([Type.number, Type.number]);
		expect(addedTypes(plan)[0]! & ~Type.number).not.toBe(0);
	});
});

describe("following a call stops where names and functions multiply", () => {
	const each = (count: number, text: (at: number) => string) =>
		Array.from({ length: count }, (_, at) => text(at)).join("\n");

	/** Every level names the function of the level before it twice. */
	const aliased = (levels: number) =>
		program(
			`const target = () => 1; var f0 = target;
${each(levels, (at) => `var a${at} = f${at}, f${at + 1} = f${at}; f${at + 1} = a${at};`)}`,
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
		expect(left! & ~Type.number).not.toBe(0);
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
