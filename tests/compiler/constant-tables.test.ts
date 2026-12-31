import { describe, expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse } from "./program.ts";

/**
 * Owner: J, literals of constants that nothing but a lookup gets to see. The runtime keeps one
 * for all the times that the code runs, so the code itself makes none.
 */

const TABLE_ELEMENT = runtime("tableElement");

/** How many literals `use` makes itself, and how many of its reads ask the runtime's. */
function tablesOf(source: string, options: Parameters<typeof planUse>[1] = {}) {
	const { ir } = planUse({ "main.js": source }, options);
	verifySsa(ir);
	const at = [...ir.op.keys()];
	return {
		made: at.filter((index) => ir.op[index] === Op.Object || ir.op[index] === Op.Array)
			.length,
		reads: at.filter(
			(index) => ir.op[index] === Op.Runtime && ir.a[index] === TABLE_ELEMENT,
		).length,
	};
}

type Case = readonly [name: string, source: string];

test.each<Case>([
	["an object", `export const use = (unit) => ({ m: "month", d: "day" })[unit]`],
	["an array", `export const use = (month) => [31, null, 31, 30, 31][month]`],
	[
		"a local that several reads share",
		`export function use(one, other) { const sizes = { s: 1, m: 2 }; return one ? sizes[one] : sizes[other] }`,
	],
	[
		"a read inside of a try block",
		`export function use(unit) { try { return { m: 1, d: 2 }[unit] } catch { return 0 } }`,
	],
])("%s that is only looked up in isn't made", (_, source) => {
	const { made, reads } = tablesOf(source);
	expect(made).toBe(0);
	expect(reads).toBeGreaterThan(0);
});

describe("a literal is still made", () => {
	test.each<Case>([
		[
			"when it can change",
			`export function use(k) { const all = { a: 1, b: 2 }; all[k] = 3; return all[k] }`,
		],
		[
			"when a call gets it as its receiver",
			`export const use = (k) => ({ a: 1, b: 2 })[k]()`,
		],
		[
			"when it is a key as well",
			`export function use() { const all = { a: 1, b: 2 }; return all[all] }`,
		],
		[
			"when other code gets it",
			`export function use(k, f) { const all = { a: 1, b: 2 }; f(all); return all[k] }`,
		],
		["when it holds an object", `export const use = (k) => ({ a: {}, b: 2 })[k]`],
		[
			"when it holds a value of its caller",
			`export const use = (k, v) => ({ a: v, b: 2 })[k]`,
		],
		[
			"when a loop reads it many times",
			`export function use(keys) { const all = { a: 1, b: 2 }; let sum = 0; for (const k of keys) sum += all[k]; return sum }`,
		],
	])("%s", (_, source) => {
		const { made, reads } = tablesOf(source);
		expect(made).toBeGreaterThan(0);
		expect(reads).toBe(0);
	});
});

describe("where a prototype can get a getter, which sees the literal", () => {
	const inLoops = (body: string) =>
		`export function use(keys) { let sum = 0; for (const some of keys) { ${body} } return sum }`;
	test.each<readonly [...Case, tables: number]>([
		["one read asks the runtime", `export const use = (k) => ({ a: 1, b: 2 })[k]`, 1],
		[
			"one read each time a loop makes it asks the runtime",
			inLoops(`sum += { a: 1, b: 2 }[some]`),
			1,
		],
		[
			"one read whose key takes a branch asks the runtime",
			inLoops(`sum += { a: 1, b: 2 }[some && some.toLowerCase()]`),
			1,
		],
		[
			"two reads get the same object",
			`export function use(k, j) { const all = { a: 1, b: 2 }; return [all[k], all[j]] }`,
			0,
		],
		[
			"the reads of an inner loop get the same object",
			inLoops(`const all = { a: 1, b: 2 }; for (const k of some) sum += all[k]`),
			0,
		],
	])("%s", (_, source, tables) => {
		expect(tablesOf(source, { mutablePrimordials: true }).reads).toBe(tables);
	});
});

test("a key that a call makes a constant gives the constant", () => {
	const { ir } = planUse({
		"main.js": `const unit = (name) => ({ m: 60, h: 3600.5, d: "day", n: null })[name]
const list = (at) => [5, -7, true, undefined, 9][at]
export const use = () => [unit("m"), unit("h"), unit("d"), unit("n"), list(1), list(2), list(3)]`,
	});
	const made = [...ir.op.keys()].find((at) => ir.op[at] === Op.Array)!;
	const constants = Array.from(
		ir.operands.subarray(ir.b[made], ir.b[made]! + 7),
		(value) => {
			const a = ir.a[value]!;
			switch (ir.op[value]) {
				case Op.Number:
					return ir.constants[a];
				case Op.String:
					return ir.names[a];
				case Op.Boolean:
					return a !== 0;
				case Op.Null:
					return null;
				default:
					return Op.Undefined === ir.op[value] ? undefined : "no constant";
			}
		},
	);
	expect(constants).toEqual([60, 3600.5, "day", null, -7, true, undefined]);
});

test("a key that the literal lacks is left to the prototype", () => {
	const { reads } = tablesOf(`const unit = (name) => ({ m: 1, d: 2 })[name]
const list = (at) => [1, 2, 3, 4][at]
export const use = () => [unit("toString"), list(4), list("length")]`);
	expect(reads).toBe(3);
});
