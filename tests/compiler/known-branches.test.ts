import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/** Per branch of `use`: whether the test that it asks is right before it. */
function asksInPlace(source: string): Array<boolean> {
	const { ir } = planUse({ "main.js": source });
	return [...ir.op.keys()]
		.filter((index) => ir.op[index] === Op.Branch)
		.map((index) => ir.a[index] === index - 1 && ir.op[index - 1] !== Op.Phi);
}

/** The branches that `use` has left. */
function branches(source: string): number {
	return planUse({ "main.js": source }).ir.op.filter((op) => op === Op.Branch).length;
}

test.each<readonly [string, source: string, left: number]>([
	[
		"how a protected block ended",
		`export function use(x, y) {
	try { x += y } finally { x ^= y & 7 }
	return x
}`,
		0,
	],
	[
		"each way out of a protected block",
		`export function use(x, y) {
	try { if (x > y) return y; x += y } finally { x ^= y & 7 }
	return x
}`,
		1,
	],
	[
		"whether a value is missing",
		`export function use(has, start) {
	const from = has ? { start } : undefined
	return from === undefined ? 0 : from.start
}`,
		1,
	],
])("a jump that decides %s takes no branch on it", (_, source, left) => {
	expect(branches(source)).toBe(left);
});

test("a way that decides nothing keeps the branch for itself", () => {
	expect(
		branches(`export function use(has, given) {
	const flag = has ? true : given
	return flag ? 1 : 2
}`),
	).toBe(2);
});

test("a predicate of comparisons branches on each of them", () => {
	const asked =
		asksInPlace(`const isBreak = (code) => code === 10 || code === 13 || code === 0x2028
export function use(code) { return isBreak(code) ? 1 : 2 }`);
	expect(asked).toEqual([true, true, true]);
});

test("a comparison moves to the branch that it is for", () => {
	const asked = asksInPlace(`export function use(x, y, list) {
	const same = x === y
	const first = list.first
	return same ? first : 0
}`);
	expect(asked).toEqual([true]);
});

test("a comparison that converts its operands stays where it is", () => {
	const asked = asksInPlace(`export function use(x, y, list) {
	const less = x < y
	const first = list.first
	return less ? first : 0
}`);
	expect(asked).toEqual([false]);
});

test("a comparison from before a loop isn't asked on each turn", () => {
	const asked = asksInPlace(`export function use(x, y, list) {
	const same = x === y
	let sum = 0
	for (let i = 0; i < 9; i++) if (same) sum += list[i]
	return sum
}`);
	expect(asked).toContain(false);
});

test("a jump passes the answer of the test that led to it instead of the test", () => {
	const { ir } = planUse({
		"main.js": `export function use(value) { return value === undefined || value.kind }`,
	});
	const test = ir.op.indexOf(Op.StrictEq);
	const passed = [...ir.op.keys()]
		.filter((index) => ir.op[index] === Op.Jump)
		.flatMap((index) => [
			...ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!),
		]);
	expect(test).toBeGreaterThanOrEqual(0);
	expect(passed).not.toContain(test);
	expect(passed.map((value) => ir.op[value])).toContain(Op.Boolean);
});
