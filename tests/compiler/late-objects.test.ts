import { describe, expect, test } from "vitest";
import { OptionalRevisits } from "../../src/compiler/analysis.ts";
import { Op, successors } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { makeObjectsLate } from "../../src/compiler/late-objects.ts";
import { analyzeModule } from "../../src/compiler/source.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse, sha256 } from "./program.ts";

/**
 * Owner: J, objects made only on the paths that need one. A literal of which the other
 * paths only read or write fields is made where something first needs the object, and
 * everything after that shares it.
 */

interface Path {
	/** How many times the path hands something to a function that isn't known. */
	readonly calls: number;
	readonly objects: number;
}

/** What each way through `use` does when nothing throws, going around a loop at most once. */
function pathsOf(ir: FamilyIr): Array<Path> {
	const found: Array<Path> = [];
	const follow = (block: number, taken: ReadonlyArray<string>, before: Path): void => {
		const ops = [...ir.op.subarray(ir.blockStart[block], ir.blockStart[block + 1])];
		const count = (wanted: number) => ops.filter((op) => op === wanted).length;
		const path = {
			calls: before.calls + count(Op.CallValue),
			objects: before.objects + count(Op.Object),
		};
		if (ops.at(-1) === Op.Return) found.push(path);
		const [first, ...others] = successors(ir, block);
		if (first === undefined) return;
		for (const next of new Set([first, ...(ops.at(-1) === Op.Check ? [] : others)])) {
			const edge = `${block}-${next}`;
			if (!taken.includes(edge)) follow(next, [...taken, edge], path);
		}
	};
	follow(0, [], { calls: 0, objects: 0 });
	return found;
}

function planned(source: string): FamilyIr {
	const { ir } = planUse({ "main.js": source });
	verifySsa(ir);
	return ir;
}

/** `use` before a plan, so that a test can choose what the pass may spend. */
const lowered = (source: string) =>
	analyzeModule("main.js", "entry", source, { digest: sha256 }).family("use");
const AMPLE = { operations: 1_000, bytes: 100_000 };

const objects = ({ op }: FamilyIr) => [...op].filter((code) => code === Op.Object).length;

type Case = readonly [name: string, source: string];

describe("only a path that hands a record to unknown code makes its object, once", () => {
	test.each<Case>([
		[
			"that returns there",
			"export function use(x, y, debug, observe) { const p = { x }; p.x = y; if (debug) return observe(p); return p.x }",
		],
		[
			"that joins the others for the reads",
			"export function use(start, end, observe) { const p = { start, end }; if (observe) observe(p); return p.end - p.start }",
		],
		[
			"and writes to the record afterwards",
			"export function use(a, observe) { const p = { a, b: 1 }; if (observe) observe(p); p.a = p.b; p.b = a; return p.a - p.b }",
		],
		[
			"twice in a row",
			"export function use(a, observe) { const p = { a }; if (observe) { observe(p); observe(p) } return p.a }",
		],
		[
			"with a handler around it",
			"export function use(a, observe) { const p = { a, seen: 0 }; if (observe) { try { observe(p) } catch { return 0 } } return p.a }",
		],
	])("%s", (_, source) => {
		const paths = pathsOf(planned(source));
		expect(new Set(paths.map(({ calls }) => calls > 0))).toEqual(new Set([true, false]));
		for (const { calls, objects } of paths) expect(objects).toBe(calls > 0 ? 1 : 0);
	});
});

test("a record in another is made only with it", () => {
	const paths = pathsOf(
		planned(
			"export function use(a, flag, observe) { const q = { a }; if (flag) { const p = { q, n: 1 }; if (observe) observe(p); return p.n } return q.a }",
		),
	);
	for (const { calls, objects } of paths) expect(objects).toBe(calls > 0 ? 2 : 0);
});

test("nothing asks whether the object is there when each way in knows", () => {
	const { op } = planned(
		"export function use(a, observe) { const p = { a, b: 1 }; if (observe) observe(p); p.a = 1; p.b = 2; return p.a - p.b }",
	);
	expect([...op].filter((code) => code === Op.Branch)).toHaveLength(1);
});

test("an object gets the values of its literal, whatever its properties are called", () => {
	const ir = planned(
		"export function use(object, b, observe) { const p = { object, b }; for (let i = 0; i < b; i++) observe(p); return b }",
	);
	const made = [...ir.op.keys()].filter((at) => ir.op[at] === Op.Object);
	expect(made).not.toEqual([]);
	for (const at of made) {
		const values = ir.operands.subarray(ir.b[at], ir.b[at]! + ir.c[at]!);
		expect([...values].map((value) => [ir.op[value], ir.a[value]])).toEqual([
			[Op.Param, 0],
			[Op.Param, 1],
		]);
	}
});

test("a round of a loop that needs no object makes none for its own literal", () => {
	const paths = pathsOf(
		planned(
			"export function use(n, at, observe) { let sum = 0; for (let i = 0; i < n; i++) { const p = { i }; if (i === at) observe(p); sum += p.i } return sum }",
		),
	);
	for (const { calls, objects } of paths) expect(objects).toBe(calls);
});

test("a loop that hands the object to its next round makes none on a path without the loop", () => {
	const ir = makeObjectsLate(
		lowered(
			"export function use(flag, observe) { const p = { n: 0 }, q = { a: 1 }; let last = 0; if (flag) do { p.n += 7; observe(q, last); last = p } while (p.n < 30); return last }",
		),
		{ revisits: new OptionalRevisits(100), growth: AMPLE },
	);
	verifySsa(ir);
	const quiet = pathsOf(ir).filter(({ calls }) => calls === 0);
	expect(quiet).not.toHaveLength(0);
	for (const { objects } of quiet) expect(objects).toBe(0);
});

test("a handler asks for the object, since making it may be what failed", () => {
	const ir = makeObjectsLate(
		lowered(
			"export function use(a, observe) { const p = { a }; try { if (observe) observe(p) } catch { return p.a } return 0 }",
		),
		{ revisits: new OptionalRevisits(100), growth: AMPLE },
	);
	verifySsa(ir);
	expect(objects(ir)).toBe(1);
	expect([...ir.op].filter((code) => code === Op.IsNullish)).toHaveLength(1);
});

test("no path makes more objects, however early the work has to stop", () => {
	const source = `export function use(n, at, observe) {
	const p = { sum: 0 }, q = { p: at }
	for (let i = 0; i < n; i++) { p.sum += i; if (i === at) observe(p); else if (i > at) observe(q) }
	return p.sum - q.p
}`;
	const ir = lowered(source);
	const most = (made: FamilyIr) =>
		Math.max(...pathsOf(made).map(({ objects }) => objects));
	const results = Array.from({ length: 120 }, (_, looks) =>
		makeObjectsLate(ir, { revisits: new OptionalRevisits(looks), growth: AMPLE }),
	);
	for (const result of results) {
		verifySsa(result);
		expect(objects(result)).toBe(objects(ir));
		expect(most(result)).toBeLessThanOrEqual(most(ir));
	}
	expect(results.at(0)).toBe(ir);
	expect(results.at(-1)).not.toBe(ir);
});

describe("a record stays the one object that its literal makes", () => {
	test.each<Case>([
		[
			"when every path needs it",
			"export function use(a, flag, observe, other) { const p = { a }; if (flag) observe(p); else other(p); return p.a }",
		],
		[
			"when it is needed where it is made",
			"export function use(a, flag, observe) { const p = { a }; observe(p); if (flag) observe(p); return p.a }",
		],
		[
			"when it has an accessor",
			"export function use(a, flag, observe) { const p = { get a() { return a } }; if (flag) observe(p); return flag }",
		],
		[
			"when asking for it in every round of a loop is more code than a small function may get",
			"export function use(n, at, observe) { const p = { sum: 0 }; for (let i = 0; i < n; i++) { p.sum += i; if (i === at) observe(p) } return p.sum }",
		],
		[
			"when a name of run time picks the field on the other path",
			"export function use(a, flag, key, observe) { const p = { a }; if (flag) observe(p); return p[key] }",
		],
	])("%s", (_, source) => {
		const ir = planned(source);
		expect(objects(ir)).toBe(1);
		for (const path of pathsOf(ir)) expect(path.objects).toBe(1);
	});
});
