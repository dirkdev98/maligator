import { describe, expect, test } from "vitest";
import { isGuardedCall, Op } from "../../src/compiler/ir.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import type { FamilyPlan } from "../../src/compiler/plan.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { countPaths } from "./paths.ts";
import { planUse } from "./program.ts";

/**
 * Owner: J, closures that a call makes for a function that runs them. The function's body and
 * the closure's own run in the caller, so nothing makes the closure or its environment there.
 */

const UNKNOWN: ReadonlyArray<number> = [Op.CallMethod, Op.CallValue];

/** How often each way through `use` makes a closure or an environment, and calls what. */
function pathsOf(plan: FamilyPlan) {
	const { op } = plan.ir;
	verifySsa(plan.ir);
	return countPaths(plan.ir, {
		closures: (at) => op[at] === Op.Closure,
		environments: (at) => op[at] === Op.Captures,
		unknown: (at) => UNKNOWN.includes(op[at]!),
		known: (at) => op[at] === Op.Call || isGuardedCall(op[at]!),
	});
}
const waysOf = (source: string) => pathsOf(planUse({ "main.js": source }));

const each = `function each(list, run) {
	let sum = 0
	for (let i = 0; i < list.length; i++) sum += run(list[i], i)
	return sum
}\n`;

/** A function that makes a call again and again, which pays for a copy of what it calls. */
const using = (params: string, call: string) =>
	`export function use(${params}) { let got; for (let at = 0; at < 9; at++) got = ${call}; return got }`;

type Case = readonly [name: string, source: string];

describe("a function that only runs what it gets needs no closure for it", () => {
	test.each<Case>([
		["without captured variables", `${each}${using("list", "each(list, (x) => x * 2)")}`],
		["over a parameter", `${each}${using("list, by", "each(list, (x) => x * by)")}`],
		["over the receiver", `${each}${using("list", "each(list, (x) => x * this.by)")}`],
		[
			"that it runs once",
			`let depth = 0
function nested(run) { depth++; const got = run(); depth--; return got }
${using("a, b", "nested(() => a + b)")}`,
		],
		[
			"that it runs on one of its paths",
			`const maybe = (run, other) => (other === undefined ? run() : other)
${using("a, b", "maybe(() => a.size, b)")}`,
		],
	])("%s", (_, source) => {
		const ways = waysOf(source);
		expect(ways.length).toBeGreaterThan(0);
		for (const way of ways)
			expect(way).toEqual({ closures: 0, environments: 0, unknown: 0, known: 0 });
	});
});

test("a method that may be another one makes the closure only for that one", () => {
	const ways = waysOf(`class List {
	constructor(all) { this.all = all }
	each(run) { let sum = 0; for (let i = 0; i < this.all.length; i++) sum += run(this.all[i]); return sum }
}
const list = new List([1, 2])
export const use = (by) => list.each((x) => x * by)`);
	expect(ways.some(({ unknown }) => unknown === 0)).toBe(true);
	expect(ways.some(({ unknown }) => unknown > 0)).toBe(true);
	for (const { closures, unknown } of ways) expect(closures).toBe(Math.min(unknown, 1));
});

describe("a closure is still made", () => {
	test.each<Case>([
		[
			"for a function that keeps it",
			`const kept = []
function keep(run) { kept.push(run); return run() }
export const use = (a) => keep(() => a)`,
		],
		[
			"for one call of a longer function that is certain",
			`let seen = 0
function noted(run) { ${"seen = seen * 3 + 1; ".repeat(LIMITS.standard.copyOnce / 3)} return run() }
export const use = (a) => noted(() => a)`,
		],
		[
			"for a function that hands it out",
			`function give(run) { return run() ? run : undefined }
export const use = (a) => give(() => a)`,
		],
		[
			"for a function too long to copy",
			`let seen = 0
function long(run) { ${"seen = seen * 3 + 1; ".repeat(LIMITS.standard.running)} return run() }
export const use = (a) => long(() => a)`,
		],
	])("%s", (_, source) => {
		for (const { closures } of waysOf(source)) expect(closures).toBeGreaterThan(0);
	});
});

test("a call inside the function that runs a closure keeps the target it had there", () => {
	const works = "seen = seen * 3 + 1; ".repeat(LIMITS.standard.copy);
	const ways = waysOf(`let seen = 0
function note(x) { ${works} return x }
function noted(run) { note(1); return run() }
${using("a", "noted(() => a)")}`);
	expect(ways.some(({ known }) => known > 0)).toBe(true);
	for (const { closures, environments, unknown } of ways)
		expect({ closures, environments, unknown }).toEqual({
			closures: 0,
			environments: 0,
			unknown: 0,
		});
});

test("a function that runs a closure can call a built-in that another module names", () => {
	const plan = planUse({
		"main.js": `import { isList } from "./lists.js"
function first(run, list) { return isList(list) ? run() : list }
${using("a, list", "first(() => a, list)")}`,
		"lists.js": "export const isList = Array.isArray",
	});
	for (const { closures, environments } of pathsOf(plan))
		expect({ closures, environments }).toEqual({ closures: 0, environments: 0 });
});
