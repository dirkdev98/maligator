import { describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { Op, OP_NAMES } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import type { LimitsName } from "../../src/compiler/limits.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import type { RuntimeName } from "../../src/compiler/runtime-operations.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { sha256 } from "./program.ts";

/** The optimized family whose function is named `name`. */
function optimized(source: string, name = "f", limits?: LimitsName): FamilyIr {
	const module = analyzeModule("main.js", "dependency", source, {
		digest: sha256,
		...(limits === undefined ? {} : { limits }),
	});
	const found = module.outline.families
		.map((summary) => module.family(summary.name))
		.find((ir) => ir.functionName === name || ir.name === name);
	if (found === undefined) throw new Error(`no family ${name}`);
	verifySsa(found);
	return found;
}

function count(ir: FamilyIr, op: keyof typeof Op): number {
	return ir.op.filter((code) => OP_NAMES[code] === op).length;
}

function runtimeCount(ir: FamilyIr, operation: RuntimeName): number {
	return ir.op.filter(
		(code, index) => code === Op.Runtime && ir.a[index] === runtime(operation),
	).length;
}

type Case = readonly [name: string, source: string, op: keyof typeof Op, left: number];

/** Each source defines `f`; the last column is how many of the operation must remain. */
const check = (_: string, source: string, op: keyof typeof Op, left: number) => {
	expect(count(optimized(source), op)).toBe(left);
};

describe("a capture slot is read once per block", () => {
	test.each<Case>([
		[
			"a parameter added to itself",
			"export const make = (x) => { const f = () => x + x; return f }",
			"CaptureRead",
			1,
		],
		[
			"the same through other names and a statement",
			"export const make = (left) => { const f = () => { const a = left; return a + left }; return f }",
			"CaptureRead",
			1,
		],
		[
			"two different bindings",
			"export const make = (x, y) => { const f = () => x + y; return f }",
			"CaptureRead",
			2,
		],
		[
			"a read in each of two blocks",
			"export const make = (x) => { const f = (c) => { if (x) c(); return x }; return f }",
			"CaptureRead",
			2,
		],
	])("%s", check);

	const reader = (body: string) =>
		`export const make = (x, g) => { ${body}; return [f, inner] }`;
	test.each<Case>([
		[
			"a constant",
			reader('const K = "text"; const f = (v) => v === K; const inner = f'),
			"CaptureRead",
			0,
		],
		[
			"a var that a declared function uses two functions further in",
			reader("var K = 7; function f() { return () => K } const inner = f()"),
			"CaptureRead",
			0,
		],
		[
			"a var with one of two constants",
			reader('var K = x ? "text" : "other"; const f = (v) => v === K; const inner = f'),
			"CaptureRead",
			1,
		],
	])("but %s", check);

	test("a mutable binding shares its context and reads its value each time", () => {
		const ir = optimized(
			"export const make = (x) => { const f = () => x + x; x++; return f }",
		);
		expect(count(ir, "CaptureRead")).toBe(1);
		expect(runtimeCount(ir, "readContext")).toBe(2);
	});
});

describe("a module variable is read once until it can have another value", () => {
	const f = (body: string) => `export function f(g) { ${body} }`;
	test.each<Case>([
		["a const", `const a = g(); ${f("g(a); return a")}`, "ModuleRead", 1],
		[
			"a const in each round of a loop, once read ahead of it",
			`const a = g(); ${f("let s = a; for (const x of g) s += x(a); return s")}`,
			"ModuleRead",
			1,
		],
		[
			"a class that nothing assigns to",
			`class A {} ${f("return [new A(g()), g instanceof A]")}`,
			"ModuleRead",
			1,
		],
		[
			"a let that nothing assigns to, in a coroutine",
			`let a = g(); export async function f(g) { await g(a); return a }`,
			"ModuleRead",
			1,
		],
		[
			"a var that nothing reads before its declaration, in a coroutine",
			`var a = g(); export async function f(g) { await g(a); return a }`,
			"ModuleRead",
			1,
		],
		[
			"a var that only module-level code assigns to",
			`var a; if (g()) a = 1; for (a of g()) f(a); ${f("g(a); return a")}`,
			"ModuleRead",
			1,
		],
		[
			"a let that a function assigns to, without a call in between",
			`let a = g(); export const set = (x) => { a = x }; ${f("return [a, typeof a, a === g]")}`,
			"ModuleRead",
			1,
		],
		[
			"what the function assigned itself",
			`let a = g(); ${f("a = g(); return [a, a]")}`,
			"ModuleRead",
			0,
		],
		[
			"a let after another one is assigned to",
			`let a = g(), b = g(); ${f("const x = a; b = 1; return [x, a, b]")}`,
			"ModuleRead",
			1,
		],
	])("%s", check);

	test.each<Case>([
		[
			"a const on two paths",
			`const a = g(); ${f("return g() ? [a] : [a, 1]")}`,
			"ModuleRead",
			2,
		],
		[
			"a let across a call that may assign to it",
			`let a = g(); export const set = (x) => { a = x }; ${f("g(a); return a")}`,
			"ModuleRead",
			2,
		],
		[
			"a let after a path that assigns to it",
			`let a = g(); ${f("const x = a; if (x) a = 1; return a")}`,
			"ModuleRead",
			2,
		],
		[
			"a var that is assigned to again, in a coroutine that waits",
			`var a = g(); a = g(); export async function f(g) { await g(a); return a }`,
			"ModuleRead",
			2,
		],
		[
			"a var that is read early, in a generator that waits",
			`f().next(); var a = g(); export function* f() { yield a; return a }`,
			"ModuleRead",
			2,
		],
		[
			"a var that a static block assigns to",
			`var a = g(); class A { static { a = 2 } } ${f("g(a); return a")}`,
			"ModuleRead",
			2,
		],
		[
			"a var that a destructuring in a function assigns to",
			`var a = g(); export const set = (x) => { [{ a }] = x }; ${f("g(a); return a")}`,
			"ModuleRead",
			2,
		],
		[
			"the read that threw in a protected block",
			`const a = g(); ${f("try { g(a) } catch { return a }")}`,
			"ModuleRead",
			2,
		],
	])("%s is read again", check);
});

describe("a module variable with one value that nothing can read early is a constant", () => {
	const f = "export function f(g) { return g === A }";
	test.each([
		["a var", `g(); var A = /* @__PURE__ */ ("text"); ${f}`],
		["a let", `g(); let A = "text"; ${f}`],
		["one of several", `g(); var A = 1, B; B = g(); ${f}`],
		["one next to a value that uses it", `var A = "text", o = { a: A }; g(o); ${f}`],
		[
			"one between functions and other values",
			`var h = () => 1, A = 1, o = g(A), { p } = o; ${f}`,
		],
		[
			"one whose reader an object already held",
			`const o = { h: () => f }; g(); var A = 1; ${f}`,
		],
		[
			"one that only a method of an earlier class reads",
			`class K { m() { return f() } } var A = 1; new K().m(); ${f}`,
		],
	])("%s", (_, source) => {
		expect(count(optimized(source), "ModuleRead")).toBe(0);
	});

	test.each([
		["a function that code calls earlier", `f(); var A = 1; ${f}`],
		["a function that code hands out earlier", `const e = f; g(e); var A = 1; ${f}`],
		[
			"a method that code calls earlier",
			`const o = { h: () => f() }; o.h(); var A = 1; ${f}`,
		],
		["a static field of an earlier class", `class K { static x = f() } var A = 1; ${f}`],
		["a static block of an earlier class", `class K { static { f() } } var A = 1; ${f}`],
		[
			"a getter that an earlier class extends",
			`const P = class { static get [g()]() { return f() } }; class K extends P {} var A = 1; ${f}`,
		],
		["its own value", `var A = f(); ${f}`],
		[
			"an unresolved dependency that may import it",
			`import "./other.js"; var A = 1; ${f}`,
		],
	])("but not one that %s may read before", (_, source) => {
		expect(count(optimized(source), "ModuleRead")).toBe(1);
	});

	test.each([
		["a function", `var A = 1; ${f} export const set = () => { A = 2 }`],
		["another declaration", `var A = 1; var A = 2; ${f}`],
		["a declaration in a block", `var A = 1; { var A = g() } ${f}`],
		["a loop", `for (var A of g()) f(); ${f}`],
	])("nor one that %s gives another value", (_, source) => {
		expect(count(optimized(source), "ModuleRead")).toBe(1);
	});
});

describe("a pure expression is computed once where its first result is still there", () => {
	test.each<Case>([
		[
			"typeof in one block",
			"export function f(x) { return [typeof x, typeof x] }",
			"TypeOf",
			1,
		],
		[
			"typeof in a dominated block",
			"export function f(x, y) { if (typeof x === y) return 1; return typeof x }",
			"TypeOf",
			1,
		],
		[
			"a test for one answer of typeof, and for any other",
			'export function f(x) { if (typeof x === "string") return 1; return typeof x != "string" ? 2 : 3 }',
			"TypeofIs",
			1,
		],
		[
			"but not a test for another answer",
			'export function f(x) { if (typeof x === "string") return 1; return typeof x === "number" ? 2 : 3 }',
			"TypeofIs",
			2,
		],
		[
			"the same with renamed bindings and a switch",
			"export function f(value, kind) { switch (typeof value) { case kind: return 1 } return typeof value }",
			"TypeOf",
			1,
		],
		[
			"arithmetic on Numbers",
			"export function f(x, y) { const a = +x; const b = +y; return a * b + a * b }",
			"Mul",
			1,
		],
		[
			"typeof of another value after a join",
			"export function f(x, y, c) { let v = x; const a = typeof v; if (c) v = y; return [a, typeof v] }",
			"TypeOf",
			2,
		],
		[
			"typeof in one arm and after the join",
			"export function f(x, c) { let a = 0; if (c) a = typeof x; return [a, typeof x] }",
			"TypeOf",
			2,
		],
		[
			"a difference whose operands are swapped",
			"export function f(x, y) { const a = +x; const b = +y; return [a - b, b - a] }",
			"Sub",
			2,
		],
		[
			"a conversion of the left operand only",
			"export function f(x, y) { const b = +y; return [x * b, x * b] }",
			"Mul",
			2,
		],
		[
			"a conversion of the right operand only",
			"export function f(x, y) { const a = +x; return [a * y, a * y] }",
			"Mul",
			2,
		],
		[
			"a factor of zero with the other sign",
			"export function f(x) { const a = +x; return [a * 0, a * -0] }",
			"Mul",
			2,
		],
		[
			"typeof on both sides of a call",
			"export function f(x, g) { const a = typeof x; g(a); return [a, typeof x] }",
			"TypeOf",
			1,
		],
		[
			"a product, which costs less than keeping it across the call",
			"export function f(x, y, g) { const a = +x; const b = +y; g(a * b); return a * b }",
			"Mul",
			2,
		],
		[
			"a comparison with null, which its reader absorbs",
			"export function f(x) { return [x === null, x === null] }",
			"StrictEq",
			2,
		],
	])("%s", check);
});

describe("a branch answers the checks its edge dominates", () => {
	test.each<Case>([
		[
			"a null check in the falsy arm",
			"export function f(x) { return x === null ? 0 : x === null ? 1 : 2 }",
			"Branch",
			1,
		],
		[
			"the same with renamed bindings, swapped operands and statements",
			"export function f(node) { if (null === node) { return 0 } if (node === null) { return 1 } return 2 }",
			"Branch",
			1,
		],
		[
			"the negation in the truthy arm",
			"export function f(x) { if (x === null) { if (x !== null) return 1; return 2 } return 3 }",
			"Branch",
			1,
		],
		[
			"truthiness of a value",
			"export function f(x, g) { if (x) { g(); if (!x) return 1; return 2 } return 3 }",
			"Branch",
			1,
		],
		[
			"a check after the arms join",
			"export function f(x, g) { if (x === null) g(); return x === null ? 1 : 2 }",
			"Branch",
			2,
		],
		[
			"a check after a join that the truthy edge enters",
			"export function f(x, g) { x === null || g(); return x === null ? 1 : 2 }",
			"Branch",
			2,
		],
		[
			"a check after a loop that a break also leaves",
			"export function f(x, g) { do { if (g()) break } while (x); return x ? 1 : 2 }",
			"Branch",
			3,
		],
		[
			"a join that brings another value",
			"export function f(x, y, c) { if (x === null) return 0; let v = x; if (c) v = y; return v === null ? 1 : 2 }",
			"Branch",
			3,
		],
		[
			"another literal",
			"export function f(x) { return x === null ? 0 : x === undefined ? 1 : 2 }",
			"Branch",
			2,
		],
		[
			"a zero of the other sign",
			"export function f(x) { const y = +x; return 1 / y === 1 / 0 ? 0 : 1 / y === 1 / -0 ? 1 : 2 }",
			"Branch",
			2,
		],
		[
			"an ordering whose converse NaN breaks",
			"export function f(x) { const y = +x; if (y < 1) return 0; return y >= 1 ? 1 : 2 }",
			"Branch",
			2,
		],
		[
			"a check in a loop that changes the value",
			"export function f(x) { while (x !== null) { x = x.next; if (x === null) return 1 } return 2 }",
			"Branch",
			2,
		],
	])("%s", check);
});

describe("an access by a key that is always the same string is one by that name", () => {
	test.each<Case>([
		["a read", 'const key = "width"; return o[key]', "GetNamed", 1],
		["a write", 'let key = "width"; o[key] = 1', "SetNamed", 1],
		["a key that a store gives", 'return o[(o.first = "width")]', "GetNamed", 1],
		["an index", 'const key = "3"; return o[key]', "GetElement", 1],
		["one of two names", 'return o[p ? "width" : "height"]', "GetElement", 1],
	])("%s", (name, body, op, left) => {
		check(name, `export const f = (o, p) => { ${body} }`, op, left);
	});
});

describe("a proven own data slot keeps its value until something can change it", () => {
	test.each<Case>([
		[
			"two reads before the object can change",
			"export function f(g, a) { const p = { x: a }; const s = [p.x, p.x]; g(p); return s }",
			"GetNamed",
			0,
		],
		[
			"the same through a second binding and separate statements",
			"export function f(send, first) { const item = { key: first }; const alias = item; const one = item.key; const two = alias.key; send(alias); return [two, one] }",
			"GetNamed",
			0,
		],
		[
			"a value written to the slot",
			"export function f(g, a, b) { const p = { x: a }; p.x = b; const s = p.x; g(p); return s }",
			"GetNamed",
			0,
		],
		[
			"a write to another proven slot",
			"export function f(g, a, b) { const p = { x: a, y: a }; p.y = b; const s = p.x; g(p); return s }",
			"GetNamed",
			0,
		],
		[
			"two reads after a write through a possible alias",
			"export function f(g, c, a, b) { const p = { x: a }; const q = c ? p : { x: b }; q.x = 1; const s = [p.x, p.x]; g(p, q); return s }",
			"GetNamed",
			1,
		],
		[
			"an unread read after a write through a possible alias",
			"export function f(g, c, a, b) { const p = { x: a }; const q = c ? p : { x: b }; q.x = 1; p.x; g(p, q) }",
			"GetNamed",
			0,
		],
		[
			"an unknown call between the reads",
			"export function f(g, a) { const p = { x: a }; g(p); const s = p.x; g(s); return [s, p.x] }",
			"GetNamed",
			2,
		],
		[
			"an unknown call on one path to a join",
			"export function f(g, c, a) { const p = { x: a }; if (c) g(p); return [p, p.x] }",
			"GetNamed",
			1,
		],
		[
			"an own write in one arm before a join",
			"export function f(g, c, a, b) { const p = { x: a }; const q = c ? p : { x: b }; if (c) q.x = 1; const s = q.x; g(p, q); return s }",
			"GetNamed",
			1,
		],
		[
			"the same write in the other arm",
			"export function f(g, c, a, b) { const p = { x: a }; const q = c ? p : { x: b }; if (c) {} else q.x = 1; const s = q.x; g(p, q); return s }",
			"GetNamed",
			1,
		],
		[
			"a loop whose body gives the object away after the read",
			"export function f(g, a) { const p = { x: a }; let s; do { s = p.x; g(p) } while (s); return s }",
			"GetNamed",
			1,
		],
		[
			"an unread read of objects that escaped before they joined",
			"export function f(g, c, a, b) { const p = { x: a }; const o = { x: b }; g(p, o); const q = c ? p : o; q.x }",
			"GetNamed",
			1,
		],
		[
			"a write through an unknown receiver",
			"export function f(q, a) { const p = { x: a }; q.x = p; return p.x }",
			"GetNamed",
			1,
		],
		[
			"a computed key of the literal, which may be the name",
			"export function f(g, k, a, b) { const p = { x: a, [k]: b }; const s = p.x; g(p); return s }",
			"GetNamed",
			1,
		],
		[
			"a receiver nothing is known about",
			"export function f(p) { return p.x + p.x }",
			"GetNamed",
			2,
		],
		[
			"an accessor of the literal",
			"export function f(g) { const p = { get x() { return g() } }; const s = [p.x, p.x]; g(p); return s }",
			"GetNamed",
			2,
		],
		[
			"a name the literal lacks",
			"export function f(g, a) { const p = { x: a }; const s = [p.z, p.z]; g(p); return s }",
			"GetNamed",
			2,
		],
		[
			"a suspension between the reads",
			"export async function f(g, a) { const p = { x: a }; g.p = p; const s = p.x; await g; return [s, p.x] }",
			"GetNamed",
			2,
		],
	])("%s", check);

	describe("where objects join", () => {
		test.each<Case>([
			[
				"two reads of a name both have",
				"export function f(g, c, a, b) { const q = c ? { x: a } : { x: b }; const s = [q.x, q.x]; g(q); return s }",
				"GetNamed",
				1,
			],
			[
				"the same after a second join, with statements and another order of names",
				"export function f(send, one, two, a) { let item = { key: a, other: 1 }; if (one) item = { other: 2, key: a }; if (two) item = { key: 3 }; const first = item.key; const second = item.key; send(item); return [first, second] }",
				"GetNamed",
				1,
			],
			[
				"a name one of them lacks",
				"export function f(g, c, a, b) { const q = c ? { x: a } : { y: b }; const s = [q.x, q.x]; g(q); return s }",
				"GetNamed",
				2,
			],
			[
				"an object of unknown origin",
				"export function f(g, c, a, b) { const q = c ? { x: a } : b; const s = [q.x, q.x]; g(q); return s }",
				"GetNamed",
				2,
			],
			[
				"an unknown call between the join and its first read",
				"export function f(g, c, a, b) { const q = c ? { x: a } : { x: b }; g(q); return [q.x, q.x] }",
				"GetNamed",
				2,
			],
			[
				"an unknown call in one arm",
				"export function f(g, c, a, b) { const p = { x: a }; const o = { x: b }; let q = p; if (c) { q = o; g(o) } return [q, q.x, q.x] }",
				"GetNamed",
				2,
			],
			[
				"an unknown call between two joins",
				"export function f(g, c, d, a, b) { let q = c ? { x: a } : { x: b }; g(q); if (d) q = { x: 1 }; return [q, q.x, q.x] }",
				"GetNamed",
				2,
			],
			[
				"a loop that takes an object it gave away",
				"export function f(g, a, b) { const o = { x: b }; let q = { x: a }; let s; do { s = [q.x, q.x]; g(o); q = o } while (s); return q }",
				"GetNamed",
				2,
			],
		])("%s", check);

		/** `size` names are each read twice after `size` joins that take one of two objects. */
		const chained = (size: number) => {
			const each = (text: (at: number) => string) =>
				Array.from({ length: size }, (_, at) => text(at));
			const literal = (value: string) =>
				`{ ${each((at) => `p${at}: ${value}`).join(", ")} }`;
			return `export function f(g, a, b) {
				const other = ${literal("b")};
				let q = ${literal("a")};
				${each((at) => `if (a === ${at}) q = other;`).join("\n")}
				const s = [${each((at) => `q.p${at}, q.p${at}`).join(", ")}];
				g(q, other);
				return s;
			}`;
		};

		test("small objects are followed through every join", () => {
			expect(count(optimized(chained(8)), "GetNamed")).toBe(8);
		});

		test("names times joins beyond the work limit keep their ordinary reads", () => {
			const left = count(optimized(chained(120)), "GetNamed");
			expect(left).toBeGreaterThan(120);
			expect(left).toBeLessThan(240);
		});
	});

	test("a proven write that nothing in the function reads still happens", () => {
		const source = "export function f(g, a, b) { const p = { x: a }; p.x = b; g(p) }";
		expect(count(optimized(source), "SetNamed")).toBe(1);
	});

	test("a literal that never escapes keeps its fields across a call", () => {
		const source = "export function f(g, a) { const p = { x: a }; g(p.x); return p.x }";
		expect(count(optimized(source), "GetNamed")).toBe(0);
	});
});

describe("an object is checked once for the private methods of a class", () => {
	const checks = (members: string, name?: string) => {
		const ir = optimized(
			`export class C { #m() { return 1 } ${members} }`,
			name,
			"apart",
		);
		const required = runtime("requirePrivate");
		return ir.op.filter(
			(code, index) => OP_NAMES[code] === "Runtime" && ir.a[index] === required,
		).length;
	};

	test.each<readonly [name: string, members: string, left: number]>([
		["two calls on one object", "f(o) { return o.#m() + o.#m() }", 1],
		[
			"another method and an accessor of the class",
			"#n() { return 2 } get #g() { return 3 } f(o) { return o.#m() + o.#n() + o.#g }",
			1,
		],
		["a call after other code ran", "f(o, g) { o.#m(); g(); return o.#m() }", 1],
		["a call on another object", "f(o, p) { return o.#m() + p.#m() }", 2],
		["an instance and a static method", "static #s() {} f(o) { o.#m(); o.#s() }", 2],
		["a call after a branch with one", "f(o, c) { if (c) o.#m(); return o.#m() }", 2],
		[
			"a handler of a call on the object",
			"f(o) { try { o.#m() } catch { return o.#m() } }",
			2,
		],
		["`this` of a public method", "f() { return this.#m() }", 1],
	])("%s", (_, members, left) => {
		expect(checks(members)).toBe(left);
	});

	test.each<readonly [of: string, members: string, name: string, left: number]>([
		[
			"a method that is only called",
			"#f() { return this.#m() } g() { this.#f() }",
			"#f",
			0,
		],
		["an accessor", "get #f() { return this.#m() } g() { return this.#f }", "get #f", 0],
		[
			"an arrow in it",
			"#f() { const h = () => this.#m(); return h } g() { this.#f() }",
			"h",
			0,
		],
		["another object in it", "#f(o) { return o.#m() } g(o) { this.#f(o) }", "#f", 1],
		[
			"a method that the class hands out",
			"#f() { return this.#m() } g() { return this.#f }",
			"#f",
			1,
		],
		["a static method", "static #f() { return this.#m() } g() { C.#f() }", "#f", 1],
		[
			"a function in it with a `this` of its own",
			"#f() { return function h() { return this.#m() } } g() { this.#f() }",
			"h",
			1,
		],
	])("`this` in %s", (_, members, name, left) => {
		expect(checks(members, name)).toBe(left);
	});
});

describe("a handler sees only what its protected block had finished", () => {
	test("a concatenation that threw is no value in its handler", () => {
		const ir = optimized(
			'export function f(x) { const t = typeof x; try { return t + "!" } catch { return t + "!" } }',
		);
		expect(count(ir, "Add")).toBe(2);
	});

	test("a check before the throw still answers in the handler", () => {
		const ir = optimized(
			"export function f(x, g) { if (x === null) return 0; try { g() } catch { return x === null ? 1 : 2 } return 3 }",
		);
		expect(count(ir, "Branch")).toBe(1);
	});
});

describe("an operation whose value nothing reads", () => {
	test.each<Case>([
		["arithmetic on Numbers", "export function f(x) { const a = +x; a * a }", "Mul", 0],
		[
			"arithmetic on a difference with a Number, which throws rather than give a BigInt",
			"export function f(x) { const a = x - 1; a * 2 }",
			"Mul",
			0,
		],
		[
			"arithmetic on a sum of Numbers or strings",
			'export function f(c) { const a = (c ? 1 : "2") + 1; a * 2 }',
			"Mul",
			0,
		],
		[
			"arithmetic on a sum that may be a BigInt",
			"export function f(x) { const a = x + x; a * 2 }",
			"Mul",
			1,
		],
		["arithmetic that may call valueOf", "export function f(x) { x * 2 }", "Mul", 1],
		[
			"the same with the constant on the left",
			"export function f(value) { 2 * value }",
			"Mul",
			1,
		],
		[
			"a concatenation, which may pass the length limit",
			"export function f(x) { const t = typeof x; t + t }",
			"Add",
			1,
		],
		[
			"an import that may not be initialized",
			'import { a } from "./b.js"; export function f() { a }',
			"ConstantRead",
			1,
		],
		[
			"taking the exception, which ends it",
			"export function f(g) { try { g() } catch {} }",
			"Exception",
			1,
		],
		["typeof", "export function f(x) { typeof x }", "TypeOf", 0],
	])("%s", check);

	test.each([
		["a read that may find the binding uninitialized", "x", "readContext"],
		["a write to a captured binding", "x = 1", "assignContext"],
	] as const)("%s stays", (_, body, operation) => {
		const source = `export const make = (g) => { const f = () => { ${body} }; g(f); let x = 0; g(() => x++); return f }`;
		expect(runtimeCount(optimized(source), operation)).toBe(1);
	});
});

describe("a condition branches on its parts, without a value for the whole", () => {
	const parts = (condition: string) => [
		["if", `if (${condition}) g()`],
		["while", `while (${condition}) g()`],
		["for", `for (; ${condition}; ) g()`],
		["do", `do g(); while (${condition})`],
		["a conditional expression", `return ${condition} ? g : 0`],
	];
	test.each([
		...parts("!a"),
		...parts("a && b"),
		...parts("!a || !(b && c)"),
		...parts("(a || b) && !!c"),
	])("%s: %s", (_, body) => {
		const ir = optimized(`export function f(a, b, c, g) { ${body} }`);
		const conditions = [...ir.op.keys()]
			.filter((index) => OP_NAMES[ir.op[index]!] === "Branch")
			.map((index) => OP_NAMES[ir.op[ir.a[index]!]!]);
		expect(new Set(conditions)).toEqual(new Set(["Param"]));
		expect(count(ir, "Not")).toBe(0);
	});
});

describe("a private field", () => {
	const members = `#value = 1;
	f(box, g) {`;
	/** How many reads of the field are left in a method that takes other objects of its class. */
	const reads = {
		"of a class that is evaluated once": (body: string) =>
			count(optimized(`export class Box { ${members} ${body} } }`), "GetNamed"),
		"of a class that a function makes": (body: string) =>
			runtimeCount(
				optimized(`export const make = () => class { ${members} ${body} } }`),
				"loadPrivate",
			),
	};

	describe.each(Object.entries(reads))("%s", (_, left) => {
		test.each<readonly [string, string, number]>([
			["is read once", "return this.#value + this.#value", 1],
			["keeps what was stored", "this.#value = g; return this.#value", 0],
			[
				"is read again after a store in what may be the same object",
				"const a = this.#value; box.#value = 2; return a + this.#value",
				2,
			],
			[
				"is read again after a call",
				"const a = this.#value; g(); return a + this.#value",
				2,
			],
		])("%s: %s", (_name, body, expected) => {
			expect(left(body)).toBe(expected);
		});
	});

	test("is read again after a store in another field only when other code ran", () => {
		const left = (between: string) =>
			count(
				optimized(`export class Box { #value = 1; #other = 2;
	f(box, g) { const a = this.#value; ${between} return a + this.#value } }`),
				"GetNamed",
			);
		expect(left("box.#other = 3;")).toBe(1);
		expect(left("box.other = 3;")).toBe(2);
	});
});

describe("a private method", () => {
	test.each<readonly [string, string, number]>([
		[
			"is looked for once, whatever ran since",
			"const a = this.#twice(); g(); return a + this.#twice()",
			1,
		],
		["is looked for in each object", "return this.#twice() + box.#twice()", 2],
		[
			"is looked for in each of two branches",
			"return g ? this.#twice() : this.#twice() + 1",
			2,
		],
	])("%s in %s", (_, body, left) => {
		const ir = optimized(
			`export class Box { #value = 1; #twice() { return this.#value * 2 }
	f(box, g) { ${body} } }`,
		);
		expect(runtimeCount(ir, "requirePrivate")).toBe(left);
	});
});
