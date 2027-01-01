import { describe, expect, test } from "vitest";
import { OptionalRevisits } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { isLiteral } from "../../src/compiler/fields.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { makeObjectsLate } from "../../src/compiler/late-objects.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { countPaths } from "./paths.ts";
import { planUse, sha256 } from "./program.ts";

/**
 * Owner: J, objects made only on the paths that need one. A literal of which the other
 * paths only read or write fields is made where something first needs the object, and
 * everything after that shares it.
 */

/** How often each path hands something to a function that isn't known, and makes an object. */
const pathsOf = (ir: FamilyIr) =>
	countPaths(ir, {
		calls: (index) => ir.op[index] === Op.CallValue,
		objects: (index) => isLiteral(ir.op[index]!),
	});

function planned(source: string): FamilyIr {
	const { ir } = planUse({ "main.js": source });
	verifySsa(ir);
	return ir;
}

/** `use` before a plan, so that a test can choose what the pass may spend. */
const lowered = (source: string) =>
	analyzeModule("main.js", "entry", source, { digest: sha256 }).family("use");
const AMPLE = { operations: 1_000, bytes: 100_000 };

const objects = ({ op }: FamilyIr) => [...op].filter(isLiteral).length;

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
		[
			"of an array that the others read by index",
			"export function use(x, y, observe) { const p = [x, y]; p[0] = y; if (observe) observe(p); p[1] = p[0]; return p[0] - p[1] }",
		],
		[
			"of an array that nothing else reads",
			"export function use(x, debug, observe) { const p = [x, 1]; if (debug) observe(p); return x }",
		],
		[
			"of an array whose length the others read",
			"export function use(x, debug, observe) { const p = [x]; if (debug) observe(p); return p.length }",
		],
	])("%s", (_, source) => {
		const paths = pathsOf(planned(source));
		expect(new Set(paths.map(({ calls }) => calls > 0))).toEqual(new Set([true, false]));
		for (const { calls, objects } of paths) expect(objects).toBe(calls > 0 ? 1 : 0);
	});
});

describe("only a path that hands on what a join gives makes the object of its literal", () => {
	test.each<Case>([
		[
			"when each way in makes one",
			"export function use(flag, x, debug, observe) { const p = flag ? { x, kind: 1 } : { x, kind: 2 }; if (debug) observe(p); return p.x + p.kind }",
		],
	])("%s", (_, source) => {
		const paths = pathsOf(planned(source));
		expect(new Set(paths.map(({ calls }) => calls > 0))).toEqual(new Set([true, false]));
		for (const { calls, objects } of paths) expect(objects).toBe(calls > 0 ? 1 : 0);
	});

	test.each<Case>([
		[
			"a literal with the field",
			"export function use(given, x, debug, observe) { const p = given ?? { x }; if (debug) observe(p); return p.x }",
		],
		[
			"a literal without any",
			"export function use(options, debug, observe) { const p = options || {}; if (debug) observe(p); return p.x }",
		],
		[
			"a literal with another field",
			"export function use(options, x, debug, observe) { const p = options ?? { x }; if (debug) observe(p); return p.other }",
		],
		[
			"an empty array that is asked for its length",
			"export function use(given, debug, observe) { const p = given || []; if (debug) observe(p); return p.length }",
		],
	])("when the other way in brings an unknown value instead of %s", (_, source) => {
		const paths = pathsOf(planned(source));
		expect(paths.some(({ objects }) => objects > 0)).toBe(true);
		for (const { calls, objects } of paths) if (calls === 0) expect(objects).toBe(0);
	});
});

test("only a path that keeps the object in a captured variable makes it", () => {
	const ir = planned(
		"export function use(x, keep) { let kept; const read = () => kept; const p = { x }; if (keep) { kept = p; return read } return p.x }",
	);
	const paths = countPaths(ir, {
		stores: (at) => ir.op[at] === Op.Runtime && ir.a[at] === runtime("assignContext"),
		objects: (at) => isLiteral(ir.op[at]!),
	});
	expect(new Set(paths.map(({ stores }) => stores))).toEqual(new Set([0, 1]));
	for (const { stores, objects } of paths) expect(objects).toBe(stores);
});

test("a test of what a join gives needs no object", () => {
	const paths = pathsOf(
		planned(
			"export function use(flag, x, debug, observe) { const p = flag ? { x } : null; if (p === null) return 0; if (debug) observe(p); return p.x }",
		),
	);
	for (const { calls, objects } of paths) expect(objects).toBe(calls);
});

test("a read of a name that the literal lacks needs no object, and one it inherits does", () => {
	const made = (name: string) =>
		new Set(
			pathsOf(
				planned(
					`export function use(x, debug, observe) { const p = { x }; if (debug) return observe(p); return p.${name} }`,
				),
			).map(({ objects }) => objects),
		);
	expect(made("other")).toEqual(new Set([0, 1]));
	expect(made("toString")).toEqual(new Set([1]));
});

test("nothing asks whether the object is there when each way in knows", () => {
	const { op } = planned(
		"export function use(a, observe) { const p = { a, b: 1 }; if (observe) observe(p); p.a = 1; p.b = 2; return p.a - p.b }",
	);
	expect([...op].filter((code) => code === Op.Branch)).toHaveLength(1);
});

test("an object gets the values of its literal, whatever its properties are called", () => {
	const ir = planned(
		"export function use(object, b, observe) { const p = { object, b }; for (let i = 0; i < b; i++) if (i > 1) observe(p); return b }",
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

test.each<Case>([
	[
		"a loop needs it in every turn",
		"export function use(n, observe) { const p = { n }; for (let i = 0; i < n; i++) observe(p); return n }",
	],
	[
		"only the other value of a join goes without",
		"export function use(n, observe) { const p = n > 4 ? { n } : null; if (p) observe(p); return n }",
	],
])("an object is made with its literal when %s", (_, source) => {
	const ir = lowered(source);
	const late = makeObjectsLate(ir, {
		revisits: new OptionalRevisits(100),
		growth: AMPLE,
	});
	expect(late).toBe(ir);
});

test("a round of a loop that needs no object makes none for its own literal", () => {
	const paths = pathsOf(
		planned(
			"export function use(n, at, observe) { let sum = 0; for (let i = 0; i < n; i++) { const p = { i }; if (i === at) observe(p); sum += p.i } return sum }",
		),
	);
	expect(new Set(paths.map(({ calls }) => calls > 0))).toEqual(new Set([true, false]));
	for (const { calls, objects } of paths) expect(objects).toBe(calls);
});

test("literals that a loop makes again and again get the first of the looks", () => {
	const ir = lowered(
		"export function use(n, at, observe) { const all = [n, at]; let sum = 0; for (let i = 0; i < n; i++) { const p = { i }; if (i === at) observe(p); else if (i > at) observe(all); sum += p.i } return sum }",
	);
	/** What paths without an observer still make. */
	const made = (looks: number) => {
		const revisits = new OptionalRevisits(looks);
		const late = makeObjectsLate(ir, { revisits, growth: AMPLE });
		const quiet = countPaths(late, {
			calls: (at) => late.op[at] === Op.CallValue,
			arrays: (at) => late.op[at] === Op.Array,
			records: (at) => late.op[at] === Op.Object,
		}).filter(({ calls }) => calls === 0);
		expect(quiet.length).toBeGreaterThan(0);
		return {
			arrays: Math.max(...quiet.map(({ arrays }) => arrays)),
			records: Math.max(...quiet.map(({ records }) => records)),
		};
	};
	expect(made(0)).toEqual({ arrays: 1, records: 1 });
	const first = Array.from({ length: 20 }, (_, at) => at + 1)
		.map(made)
		.find(({ arrays, records }) => arrays + records < 2);
	expect(first).toEqual({ arrays: 1, records: 0 });
	expect(made(100)).toEqual({ arrays: 0, records: 0 });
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

test("a call still leads to its handler when a test of a record comes before it", () => {
	const ir = planned(
		`export function use(flag, other, run) {
			const value = flag ? { a: 1 } : other;
			try { return typeof value + run() + value.a } catch { return 0 }
		}`,
	);
	const call = ir.op.indexOf(Op.CallValue);
	const end = ir.blockStart.findIndex((start) => start > call) - 1;
	expect(ir.op[ir.blockStart[end + 1]! - 1]).toBe(Op.Check);
});

test("no path makes more objects, however early the work has to stop", () => {
	const source = `export function use(n, at, observe) {
	const p = { sum: 0 }, q = { p: at }
	for (let i = 0; i < n; i++) { p.sum += i; if (i === at) observe(p); else if (i > at) observe(q) }
	return p.sum - q.p
}`;
	const ir = lowered(source);
	const byPath = (made: FamilyIr) =>
		pathsOf(made)
			.map(({ objects }) => objects)
			.toSorted();
	const before = byPath(ir);
	const ceiling = Math.max(...before);
	expect(before.length).toBeGreaterThan(0);
	const results = Array.from({ length: 120 }, (_, looks) =>
		makeObjectsLate(ir, { revisits: new OptionalRevisits(looks), growth: AMPLE }),
	);
	for (const result of results) {
		verifySsa(result);
		const allocations = byPath(result);
		expect(allocations.length).toBeGreaterThan(0);
		expect(Math.max(...allocations)).toBeLessThanOrEqual(ceiling);
	}
	expect(byPath(results[0]!)).toEqual(before);
	expect(Math.min(...byPath(results.at(-1)!))).toBeLessThan(Math.min(...before));
});

describe("jumps on the way to a handler may join before it", () => {
	const fail = "function fail(v) { if (v & 3) throw Error() }\n";
	test.each<Case>([
		[
			"without values to carry",
			"const keep = (o) => { push(o) }; use = () => { let s; try { if (p > q) { const h = { a }; if (p > q) keep(h); if (q) keep(h); s += 1 } a } catch {} s }",
		],
		[
			"with the values of the paths",
			`${fail}function use(p) { let s; const h = {}; try { for (let i; ; i++) { if (fail(p)) {} s += Number(h.a) } } catch {} s += h } for (const f of [use]) {}`,
		],
		[
			"with a constant for the handler",
			`${fail}function use(q) { let s; const h = {}; try { for (let i = 0; i < 2;) { s = 1; h.a = fail(q) } } catch {} return s } for (const f of [use]) {}`,
		],
	])("%s", (_name, source) => {
		verifySsa(planUse({ "main.cjs": source }).ir);
	});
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
			"export function use(a, flag, observe) { const p = { get a() { return a } }; if (flag) observe(p); return p.a }",
		],
		[
			"when asking for it in every round of a loop is more code than a small function may get",
			`export function use(n, at, observe) { const p = { sum: 0 }; for (let i = 0; i < n; i++) { ${"p.sum += i; ".repeat(8)} if (i === at) observe(p) } return p.sum }`,
		],
		[
			"when the other path changes the length of an array",
			"export function use(a, flag, observe) { const p = [a, 1]; if (flag) observe(p); p.length = 1; return a }",
		],
		[
			"when a read past the end of an array asks its prototype",
			"export function use(a, flag, observe) { const p = [a, 1]; if (flag) observe(p); return p[2] }",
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
