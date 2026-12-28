import { describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { checkEntries } from "../../src/compiler/plan.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { planUse, sha256 } from "./program.ts";

/**
 * Owner: I, what branches prove about the kinds of a value. Subtracting from a value that may
 * be an object, a symbol or a BigInt can run code or throw, so a subtraction that nothing
 * reads only goes where the branches on the way there rule those out.
 */

function optimized(source: string): FamilyIr {
	return analyzeModule("main.js", "dependency", source, { digest: sha256 }).family("f");
}

const count = (ir: FamilyIr, op: number) => ir.op.filter((code) => code === op).length;

const subtractions = (body: string) =>
	count(optimized(`function f(x, y, g) { ${body}; return g }`), Op.Sub);

/** A condition, whether it holds and whether that leaves only what converts silently. */
type Case = readonly [condition: string, holds: boolean, isSilent: boolean];

describe("where a test held or failed, only the kinds that it leaves are converted", () => {
	const check = (condition: string, holds: boolean, isSilent: boolean) => {
		const body = holds
			? `if (${condition}) { x - 1 }`
			: `if (${condition}) { g() } else { x - 1 }`;
		expect(subtractions(body)).toBe(isSilent ? 0 : 1);
	};

	test.each<Case>([
		['typeof x === "number"', true, true],
		['typeof x === "number"', false, false],
		['"string" == typeof x', true, true],
		['typeof x !== "boolean"', false, true],
		['typeof x !== "boolean"', true, false],
		['typeof x === "undefined"', true, true],
		// An object gives "object" and so does null, which an answer of "function" leaves out.
		['typeof x === "object"', true, false],
		['typeof x === "function"', true, false],
		['typeof x === "bigint"', true, false],
		['typeof x === "symbol"', true, false],
		['typeof x === "Number"', false, false],
		["typeof x === y", true, false],
	])("%s, which is %s", check);

	test.each<Case>([
		["x === 5", true, true],
		["x === 5", false, false],
		['x === "a"', true, true],
		["x === null", true, true],
		["x !== undefined", false, true],
		// An object can convert to the literal.
		["x == 5", true, false],
		['x == "a"', true, false],
		["x == null", true, true],
		["undefined == x", true, true],
		["x != null", false, true],
		["x == null", false, false],
		["x === y", true, false],
		["x < 5", true, false],
	])("%s, which is %s", check);

	test.each<Case>([
		["Number.isInteger(x)", true, true],
		["Number.isInteger(x)", false, false],
		["Number.isNaN(x)", true, true],
		["Array.isArray(x)", true, false],
		// A BigInt is falsy too.
		["!x", true, false],
		["!x && x !== 0n", true, false],
	])("%s, which is %s", check);

	test.each<Case>([
		// Of the values that `typeof` calls objects, only null is falsy.
		['!x && typeof x === "object"', true, true],
		['x && typeof x === "object"', true, false],
		['typeof x !== "object" && typeof x !== "function" && x == null', true, true],
		['typeof x !== "symbol" && x !== null && !x && typeof x !== "bigint"', true, true],
	])("several at once: %s, which is %s", check);
});

describe("a test counts wherever only its edge leads", () => {
	test.each([
		["behind an early return", 'if (typeof x !== "number") return 1; g(); x - 1'],
		["in a loop inside it", "if (x == null) while (g()) x - 1"],
		["behind the right side of `&&`", 'if (typeof x === "number" && g()) x - 1'],
		[
			"in both arms of a test inside it",
			'if (typeof x === "string") { if (y) g(); else y(); x - 1 }',
		],
		["through a second negation", 'if (!!(typeof x === "number")) x - 1'],
		[
			"in a handler that only what it leads to can reach",
			'try { if (typeof x === "number") g() } catch { x - 1 }',
		],
		[
			"when the test has a name",
			'const isNumber = typeof x === "number"; g(); if (isNumber) x - 1',
		],
	])("%s", (_, body) => {
		expect(subtractions(body)).toBe(0);
	});

	test.each([
		["where another way leads there too", 'if (typeof x === "number" || g()) x - 1'],
		["behind the join of its edges", 'if (typeof x === "number") g(); x - 1'],
		["for another value", 'if (typeof y === "number") x - 1'],
		[
			"for what the variable holds later",
			'if (typeof x === "number") { x = g(); x - 1 }',
		],
		[
			"for what a loop puts in the variable",
			'while (typeof x === "number") { x = g(); x - 1 }',
		],
		[
			"at the start of a loop that it only ends",
			'do { x - 1; x = g() } while (typeof x === "number")',
		],
		["before it", 'x - 1; if (typeof x === "number") g()'],
		[
			"in a handler that more leads to",
			'try { g(); if (typeof x === "number") g() } catch { x - 1 }',
		],
	])("but not %s", (_, body) => expect(subtractions(body)).toBe(1));
});

describe("a test that the kinds left settle is not made", () => {
	const calls = (body: string) =>
		count(optimized(`function f(x, g) { ${body}; return x }`), Op.CallValue);

	test.each([
		["what is truthy is not nullish", "if (x) { if (x == null) g() }"],
		["nor is an Array", "if (Array.isArray(x)) { if (x === undefined) g() }"],
		[
			"one kind is not another",
			'if (typeof x === "string") { if (typeof x === "number") g() }',
		],
		[
			"what is equal to a string is one",
			'if (x === "a") { if (typeof x !== "string") g() }',
		],
	])("%s", (_, body) => expect(calls(body)).toBe(0));

	test.each([
		[
			"null is an object to `typeof`",
			'if (typeof x === "object") { if (x === null) g() }',
		],
		["a function is not null", 'if (typeof x !== "function") { if (x === null) g() }'],
		["a falsy value can be anything but an object", "if (!x) { if (x === 0) g() }"],
		[
			"what equals a number loosely can be a string",
			'if (x == 1) { if (typeof x === "string") g() }',
		],
	])("but %s", (_, body) => expect(calls(body)).toBe(1));
});

describe("a value that is a Number where a loop takes it leaves the loop's variable a Number", () => {
	/** Whether converting the variable that a loop ends with can still run code. */
	const converts = (update: string) =>
		subtractions(`let last = 0; while (g()) { ${update} } last - 1`);

	test("by the jump that passes it", () => {
		expect(converts('if (typeof x === "number") last = x')).toBe(0);
	});
	test("but not by a jump behind the test", () => {
		expect(converts('if (typeof x === "number") g(); last = x')).toBe(1);
	});
});

describe("a constructor knows what `this` is", () => {
	const callsIn = (source: string, name: string) => {
		const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
		const [ir, ...others] = module.outline.families
			.map((summary) => module.family(summary.name))
			.filter((family) => family.op.includes(Op.CallValue));
		expect(others, name).toEqual([]);
		return ir === undefined ? 0 : count(ir, Op.CallValue);
	};
	const asks = "if (this == null) g()";

	test.each([
		["of a class", `export const f = (g) => class { constructor() { ${asks} } }`],
		[
			"with a field and a method beside it",
			`export const f = (g) => class { a = 1; b() {} constructor() { this.c = 2; ${asks} } }`,
		],
	])("%s", (name, source) => expect(callsIn(source, name)).toBe(0));

	test.each([
		["a method", `export const f = (g) => class { a() { ${asks} } }`],
		["a static method", `export const f = (g) => class { static a() { ${asks} } }`],
		["a function that `new` can call", `export const f = (g) => function () { ${asks} }`],
	])("but not %s", (name, source) => expect(callsIn(source, name)).toBe(1));
});

describe("a Number that the caller of a private entry was promised is still one in its plan", () => {
	/** Plans a caller of `add`, and gives what it passes that in registers. */
	const promised = (caller: string) => {
		const source = `function add(p, q) { return p + q }\nexport ${caller}`;
		const plan = planUse({ "main.js": source }, { keepCalls: true });
		expect(() => checkEntries(plan)).not.toThrow();
		return plan.ir.callees.flatMap((callee) =>
			callee.kind === "symbol" && callee.entry !== undefined
				? [callee.entry.signature?.parameters]
				: [],
		);
	};
	const isNumber = 'typeof x === "number"';
	const pass = "return add(x + 1 + 1, 4) - 1";

	test.each([
		[
			"behind several integers",
			`function use(o) { const x = o.k; let y = 0
				if (x === 1) y = x + 1; else if (x === 2) y = x + 2; else if (x === 3) y = x + 3
				o.f(); return add(y, 4) - 1 }`,
		],
		[
			"behind a search among integers",
			`function use(o) { const x = o.k; let y = 0
				switch (x) { ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((at) => `case ${at}: y = x + ${at}; break`).join("\n")} }
				o.f(); return add(y, 4) - 1 }`,
		],
		[
			"over an await",
			`async function use(x, g) { if (${isNumber}) { await g(); ${pass} } }`,
		],
		["over a yield", `function* use(x, g) { if (${isNumber}) { yield g(); ${pass} } }`],
		[
			"over a yield, when it was read behind another",
			`function* use(o, g) { yield g(); const x = o.k; if (${isNumber}) { yield g(); ${pass} } }`,
		],
		[
			"over two suspensions",
			`async function use(x, g) { if (${isNumber}) { await g(); await g(); ${pass} } }`,
		],
		[
			"in a loop that suspends",
			`async function use(x, g) { if (!(${isNumber})) return
				let sum = 0
				while (await g()) sum = add(x + 1 + 1, sum) - 1
				return sum }`,
		],
	])("%s", (_, caller) => {
		expect(promised(caller)).toEqual([[Type.number, Type.number]]);
	});

	test("and nobody promises one of which only the answer of its test is saved", () => {
		const caller = `async function use(x, g) { const is = ${isNumber}; await g(); if (is) ${pass} }`;
		expect(promised(caller)).toEqual([]);
	});
});
