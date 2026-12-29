import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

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
