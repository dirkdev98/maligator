import { describe, expect, test, vi } from "vitest";
import {
	FamilyAnalysis,
	observeAnalyses,
	OptionalRevisits,
} from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { takeLiteralsApart } from "../../src/compiler/records.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse, sha256, watched } from "./program.ts";

/**
 * Owner: J, private record fields across writes and joins. An object that only its own
 * function's reads and writes of its own fields can observe is never made: each read gets
 * the value of the last write on its path, and a phi where paths bring different ones.
 */

function optimized(source: string): FamilyIr {
	const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
	const ir = module.family("f");
	verifySsa(ir);
	return ir;
}

const RECORD_OPERATIONS = new Set<number>([
	Op.Object,
	Op.GetNamed,
	Op.SetNamed,
	Op.SetNamedSloppy,
]);
const recordOperations = ({ op }: FamilyIr) =>
	[...op].filter((code) => RECORD_OPERATIONS.has(code)).length;
const objects = ({ op }: FamilyIr) => [...op].filter((code) => code === Op.Object).length;
const writes = ({ op }: FamilyIr) =>
	[...op].filter((code) => code === Op.SetNamed || code === Op.SetNamedSloppy).length;

type Case = readonly [name: string, source: string];

describe("a record that never leaves its function is no object", () => {
	test.each<Case>([
		["read", "function f(a, b) { return { start: a(), end: b() }.end }"],
		[
			"destructured",
			"function f(a, b) { const { x, y } = { x: a(), y: b() }; return x - y }",
		],
		[
			"updated",
			"function f(a, b) { const p = { start: 0, end: a() }; p.end = b(); return p.end }",
		],
		[
			"updated through a compound assignment, under other names",
			"function f(first, next) { const cell = { sum: first() }; cell.sum += next(); cell.sum++; return cell.sum }",
		],
		[
			"joined",
			"function f(flag, a, b) { const p = flag ? { end: a() } : { end: b() }; return p.end }",
		],
		[
			"joined with a record that has other fields too",
			"function f(flag, a) { let at; if (flag) at = { to: a, from: 1 }; else at = { size: 3, from: a }; return at.from }",
		],
		[
			"updated on one path",
			"function f(flag, a) { const p = { end: 0 }; if (flag) p.end = a(); return p.end }",
		],
		[
			"joined, then updated",
			"function f(flag, a) { const p = flag ? { n: 1 } : { n: a }; p.n = p.n + 1; return p.n }",
		],
		[
			"records stored in a joined holder",
			"function f(flag, a, b) { const p = flag ? { box: { x: a() } } : { box: { x: b() } }; return p.box.x }",
		],
		[
			"a field overwritten with a new record before it is read",
			"function f(a, b) { const p = { value: { x: a() } }; p.value = { x: b() }; return p.value.x }",
		],
		[
			"a cycle of private fields that nobody reads",
			"function f(a) { const p = { next: null, x: a() }; const q = { next: p }; p.next = q; return p.x }",
		],
		[
			"updated in a loop",
			"function f(go) { const p = { n: 0, last: 1 }; while (go(p.n)) { p.last = p.n; p.n++ } return p.last }",
		],
		[
			"replaced in every round of a loop",
			"function f(go) { let p = { n: 0 }; while (go(p.n)) p = { n: p.n + 1 }; return p.n }",
		],
		[
			"kept in some rounds of a loop and replaced in others",
			"function f(go) { let p = { n: 0 }; while (go(p.n)) { if (go(1)) continue; p = { n: p.n + 1 } } return p.n }",
		],
		[
			"joined with one that lacks the field",
			"function f(flag) { const p = flag ? { n: 1 } : { m: 2 }; return p.n }",
		],
		[
			"given another field on some paths",
			"function f(flag, a) { const p = { n: a }; if (flag) p.m = 1; return p.m }",
		],
		[
			"exchanged with another in a loop",
			"function f(go) { let a = { n: 0 }, b = { n: 1 }; while (go()) { const t = a; a = b; b = t; a.n++ } return a.n - b.n }",
		],
		[
			"updated before a throw that its handler sees",
			"function f(a) { const p = { n: 0 }; try { p.n = 1; a(); p.n = 2; a() } catch { return p.n } return 3 }",
		],
		[
			"updated across a suspension",
			"async function f(a) { const p = { n: 0 }; while (p.n < 3) { p.n++; await a() } return p.n }",
		],
	])("%s", (_, source) => {
		expect(recordOperations(optimized(source))).toBe(0);
	});
});

describe("a record that only code that never runs hands on is no object", () => {
	test.each<Case>([
		[
			"to a call",
			"function f(a, y, log) { const p = { n: a }; p.n = y; if (false) log(p); return p.n }",
		],
		[
			"in a loop",
			"function f(go, log) { const p = { n: 0 }; while (go(p.n)) { p.n = go(); if (false) log(p) } return p.n }",
		],
		[
			"in an arm that writes it too",
			"function f(y, log) { const p = { n: 0 }; if (true) p.n = y(); else { log(p); p.n = 2 } return p.n }",
		],
		[
			"to a join with a value of unknown origin",
			"function f(y, other) { let p = { n: y }; if (false) p = other; return p.n }",
		],
		[
			"in a block whose handler runs",
			"function f(a, y) { const p = { n: 0 }; try { p.n = 1; y(); p.n = 2; if (false) a(p) } catch { return p.n } return p.n }",
		],
		[
			"in a block that can no longer throw",
			"function f(a, y) { const p = { n: a }; let r = 0; try { p.n = y; if (false) a(p) } catch { r = 1 } return p.n + r }",
		],
	])("%s", (_, source) => {
		expect(recordOperations(optimized(source))).toBe(0);
	});
});

describe("a record that a private record holds is no object either", () => {
	test.each<Case>([
		[
			"read",
			"function f(x, y) { const p = { a: { v: x }, b: { v: y } }; return p.b.v - p.a.v }",
		],
		[
			"written under two names",
			"function f(a) { const p = { in: { n: 0 } }; const q = p.in; q.n = a(); return p.in.n }",
		],
		[
			"held twice by one record",
			"function f(a) { const o = { n: 0 }, p = { x: o, y: o }; p.x.n = a(); return p.y.n }",
		],
		[
			"held by a record that is held itself",
			"function f(a) { const p = { a: { b: { c: a } } }; p.a.b.c += 1; return p.a.b.c }",
		],
		[
			"written in a loop",
			"function f(go) { const p = { at: { n: 0 }, to: 3 }; while (go(p.at.n)) p.at.n++; return p.at.n + p.to }",
		],
	])("%s", (_, source) => {
		expect(recordOperations(optimized(source))).toBe(0);
	});

	test("but a field that got another object since gives that one", () => {
		const ir = optimized(
			"function f(a) { const p = { in: { n: 0 } }; p.in = a; return p.in.n }",
		);
		const read = ir.op.indexOf(Op.GetNamed);
		expect(ir.op[ir.a[read]!]).toBe(Op.Param);
	});

	test("but it stays one, with its holder, when that keeps its object for its size", () => {
		const updates = "if (go()) p.n = go(); ".repeat(40);
		const ir = optimized(
			`function f(go) { const p = { n: 0, in: { v: go() } }; ${updates}return p.n + p.in.v }`,
		);
		expect(objects(ir)).toBe(2);
	});
});

test("a holder and its children are made on either publication path", () => {
	const { ir } = planUse({
		"main.js": `export function use(flag, value, send, other) {
			const leaf = [{ value }];
			const tree = { leaf, same: leaf };
			if (flag === 1) send(tree);
			if (flag === 2) other(tree);
			return value;
		}`,
	});
	verifySsa(ir);
	expect(
		[...ir.op.subarray(0, ir.blockStart[1])].filter(
			(op) => op === Op.Object || op === Op.Array,
		),
	).toEqual([]);
});

describe("a record that something else may observe stays an object with all its writes", () => {
	test.each<readonly [name: string, source: string, retainedWrites: number]>([
		[
			"a callback that receives it",
			"function f(a) { const p = { n: 0 }; a(p); p.n = 1; return p.n }",
			1,
		],
		[
			"a closure that keeps it",
			"function f(a) { const p = { n: 0 }; a(() => p); p.n = 1; return p.n }",
			1,
		],
		["a return", "function f(a) { const p = { n: 0 }; p.n = a; return p }", 1],
		[
			"a comparison of its identity",
			"function f(a) { const p = { n: a }; p.n = 1; return p === a || p.n }",
			1,
		],
		["itself as a field", "function f(a) { const p = { n: a }; p.n = p; return p.n }", 1],
		[
			"a call on a path that may run",
			"function f(flag, y, log) { const p = { n: 0 }; p.n = y; if (flag) log(p); return p.n }",
			1,
		],
		[
			"a call after one that never runs",
			"function f(y, log) { const p = { n: 0 }; p.n = y; if (false) log(p); log(p); return p.n }",
			1,
		],
		[
			"an object that a call gets with the record in it",
			"function f(a) { const p = { in: { n: 0 } }; a(p); p.in.n = 1; return p.in.n }",
			1,
		],
		[
			"one of two records that hold different ones",
			"function f(flag, a) { const o = { n: a }; const p = flag ? { in: o } : { in: { n: 1 } }; p.in.n = 2; return o.n }",
			1,
		],
		[
			"another object that takes it as a field",
			"function f(a) { const p = { n: a }, q = { m: 0 }; q.m = p; p.n = 1; return q }",
			2,
		],
		[
			"another object that takes it by the name a record has for it",
			"function f(a, x) { const p = { x }, h = { p }; a.x = h.p }",
			1,
		],
		[
			"a rest pattern",
			"function f(a) { const p = { n: a, m: 0 }; p.n = 1; const { m, ...rest } = p; return rest }",
			1,
		],
		[
			"a second name that is still used after a join and a write",
			"function f(flag) { const a = { n: 0 }; let p = { n: 1 }; if (flag) p = a; p.n = 7; return a.n }",
			1,
		],
		[
			"two joined names of one record",
			"function f(flag) { const a = { n: 0 }; let p = { n: 1 }, q = { n: 2 }; if (flag) { p = a; q = a } p.n = 7; return q.n }",
			1,
		],
		[
			"a join with a record that a callback received",
			"function f(flag, a) { const q = { n: 0 }; a(q); let p = { n: 1 }; if (flag) p = q; p.n = 2; return p.n }",
			1,
		],
		[
			"a join with a value of unknown origin",
			"function f(flag, other) { const p = flag ? { n: 1 } : other; return p.n }",
			0,
		],
		[
			"a field it inherits",
			"function f(a) { const p = { n: a }; return p.constructor }",
			0,
		],
		[
			"a write to a field it inherits",
			"function f(a) { const p = { n: a }; p.toString = 1; return p.n }",
			1,
		],
		["a getter", "function f(a) { const p = { get n() { return a() } }; return p.n }", 0],
		[
			"a setter",
			"function f(a) { const p = { set n(v) { a(v) } }; p.n = 1; return p.n }",
			1,
		],
		[
			"a getter of one of the joined records",
			"function f(flag, a) { const p = flag ? { n: 1 } : { get n() { return a() } }; return p.n }",
			0,
		],
		["a prototype", "function f(a) { const p = { n: 1, __proto__: a }; return p.n }", 0],
		[
			"a computed key",
			"function f(key) { const p = { n: 1 }; p.n = 2; return p[key] }",
			1,
		],
	])("%s", (_, source, retainedWrites) => {
		const ir = optimized(source);
		expect(objects(ir)).toBeGreaterThan(0);
		expect(writes(ir)).toBe(retainedWrites);
	});
});

test("an updated record keeps both calls, in order, and the value of the second", () => {
	const ir = optimized(
		"function f(a, b) { const p = { start: 0, end: a() }; p.end = b(); return p.end }",
	);
	const calls = [...ir.op.entries()].flatMap(([index, op]) =>
		op === Op.CallValue ? [index] : [],
	);
	expect(calls.map((call) => ir.a[ir.a[call]!])).toEqual([0, 1]);
	expect(ir.a[ir.op.indexOf(Op.Return)]).toBe(calls[1]);
});

test("a joined record is one phi over the values of its arms", () => {
	const ir = optimized(
		"function f(flag, a, b) { const p = flag ? { end: a() } : { end: b() }; return p.end }",
	);
	const phi = ir.a[ir.op.indexOf(Op.Return)]!;
	expect(ir.op[phi]).toBe(Op.Phi);
	const analysis = FamilyAnalysis.begin(ir, "arm64");
	try {
		const { phiStart, phiValues } = analysis.phis;
		const arms = [...phiValues.subarray(phiStart[phi], phiStart[phi + 1])];
		expect(arms.map((value) => ir.op[value])).toEqual([Op.CallValue, Op.CallValue]);
		expect(new Set(arms.map((value) => analysis.blockOf[value])).size).toBe(2);
	} finally {
		analysis.finish();
	}
});

test("the header of a loop sees what a loop inside it writes", () => {
	const ir = optimized(`function f(go, leave) {
	const p = { n: 0 };
	while (go(p.n)) for (;;) { if (leave()) break; p.n++ }
	return p.n }`);
	expect(recordOperations(ir)).toBe(0);
	const argument = [...ir.op.entries()].flatMap(([index, op]) =>
		op === Op.CallValue && ir.c[index] === 1 ? [ir.operands[ir.b[index]!]!] : [],
	);
	expect(argument.map((value) => ir.op[value])).toEqual([Op.Phi]);
	expect(ir.a[ir.op.indexOf(Op.Return)]).toBe(argument[0]);
});

describe("fields across many joins", () => {
	const each = (count: number, text: (at: number) => string) =>
		Array.from({ length: count }, (_, at) => text(at)).join(" ");
	const updates = (record: string, count: number, value: string) =>
		each(count, () => `if (go()) ${record}.n = ${value};`);
	const LONG = "go() + go() + go() + go()";

	test("a join gets a phi only for the field that a path to it writes", () => {
		const ir =
			optimized(`function f(go) { const p = { ${each(20, (i) => `p${i}: go(),`)} };
		${each(20, (i) => `if (go()) p.p${i} = ${LONG};`)}
		return [${each(20, (i) => `p.p${i},`)}] }`);
		expect(objects(ir)).toBe(0);
		expect([...ir.op].filter((op) => op === Op.Phi).length).toBe(20);
	});

	test("a record keeps its object when following it takes long next to its function", () => {
		const updated = (value: string) =>
			objects(
				optimized(
					`function f(go) { const p = { n: 0 }; ${updates("p", 40, value)} return p.n }`,
				),
			);
		expect(updated(LONG)).toBe(0);
		expect(updated("go()")).toBe(1);
	});

	test("a record that is done with before that is still taken apart", () => {
		const ir = optimized(`function f(go) {
		const first = { x: 0 }; if (go()) first.x = go(); go(first.x);
		const p = { n: 0 }; ${updates("p", 40, "go()")} return p.n }`);
		expect(objects(ir)).toBe(1);
		expect([...ir.op.entries()].filter(([, op]) => op === Op.GetNamed).length).toBe(1);
	});

	test("a record keeps its object when its phis would take more code", () => {
		const updatedInOne = (paths: number, value = "go()") =>
			objects(
				optimized(`function f(go) { const p = { n: 0 };
		switch (go()) { ${each(paths, (at) => `case ${at}: ${at === 0 ? "p.n = " : ""}${LONG}; break;`)} }
		return ${value} + p.n }`),
			);
		expect(updatedInOne(40)).toBe(0);
		expect(updatedInOne(80)).toBe(1);
	});
});

describe("finding out about many records or fields looks at each of them a few times", () => {
	/** `f` as it was lowered, with its records still objects. */
	function lowered(source: string): FamilyIr {
		const revisions: Array<FamilyIr> = [];
		observeAnalyses(({ ir }) => revisions.push(ir));
		try {
			optimized(source);
		} finally {
			observeAnalyses(undefined);
		}
		return revisions.find(({ name }) => name === "f")!;
	}

	/**
	 * How often taking records apart reads a property of a literal or a value passed on, or
	 * looks up what it knows of a value.
	 */
	function looks(source: string, reads: number, quota?: number): number {
		const ir = lowered(source);
		let count = 0;
		const look = () => count++;
		const seen = {
			...ir,
			literals: ir.literals.map((literal) => watched(literal, look)),
			operands: watched(ir.operands, look),
		};
		let analysis = FamilyAnalysis.begin(seen, "optimize");
		const get = vi.spyOn(Map.prototype, "get");
		try {
			analysis = takeLiteralsApart(analysis, {
				revisits: new OptionalRevisits(quota ?? ir.length),
			});
			const { op } = analysis.ir;
			const total = count + get.mock.calls.length;
			expect([...op].filter((code) => code === Op.GetNamed)).toHaveLength(reads);
			return total;
		} finally {
			get.mockRestore();
			analysis.finish();
		}
	}

	const many = (count: number, text: (at: number) => string, by = ", ") =>
		Array.from({ length: count }, (_, at) => text(at)).join(by);

	const none = () => 0;
	const all = (count: number) => count;
	test.each<
		readonly [
			name: string,
			source: (count: number) => string,
			reads: (count: number) => number,
		]
	>([
		[
			"a wide literal whose every field is read",
			(count) =>
				`function f(a) { const p = { ${many(count, (at) => `k${at}: a`)} }; return [${many(count, (at) => `p.k${at}`)}] }`,
			none,
		],
		[
			"records that meet at one join",
			(count) =>
				`function f(go) { let ${many(count, (at) => `p${at}`)}; if (go()) { ${many(count, (at) => `p${at} = { n: go() }`, "; ")} } else { ${many(count, (at) => `p${at} = { n: ${at} }`, "; ")} } return [${many(count, (at) => `p${at}.n`)}] }`,
			none,
		],
		[
			"a literal with a getter that meets a record at many joins",
			(count) =>
				`function f(go) { const wide = { ${many(count, (at) => `k${at}: go`)}, get last() { return 1 } }; return [${many(count, () => "(go() ? wide : { n: 1 }).n")}] }`,
			all,
		],
		[
			"records that one literal holds",
			(count) =>
				`function f(a) { const all = { ${many(count, (at) => `k${at}: { n: a }`)} }; return [${many(count, (at) => `all.k${at}.n`)}] }`,
			none,
		],
		[
			"records that one array holds",
			(count) =>
				`function f(a) { const all = [${many(count, () => "{ n: a }")}]; return [${many(count, (at) => `all[${at}].n`)}] }`,
			none,
		],
		[
			"arrays that meet at one join and are written there",
			(count) =>
				`function f(go) { let p; switch (go()) { ${many(count, (at) => `case ${at}: p = [go(), 1]; break`, "; ")}; default: p = [0, 1] } ${many(count, (at) => `p[1] = ${at}`, "; ")}; return p[0] - p[1] }`,
			none,
		],
		[
			"a record that a literal holds under many names",
			(count) =>
				`function f(a) { const p = { n: a }, all = { ${many(count, (at) => `k${at}: p`)} }; return [${many(count, (at) => `all.k${at}.n`)}] }`,
			none,
		],
		[
			"records that each take a field of the one before",
			(count) =>
				`function f(a) { const p0 = { n: a }; ${many(count, (at) => `const p${at + 1} = { n: p${at}.n }`, "; ")}; return [${many(count, (at) => `p${at}.n`)}] }`,
			none,
		],
	])("%s", (_, source, reads) => {
		const [half, whole] = [100, 200].map((count) => looks(source(count), reads(count)));
		expect(whole).toBeLessThan(2.5 * half!);
	});

	test("a join is read no further than the quota goes", () => {
		const records = 400;
		const join = (use: string) =>
			`function f(go) { let p; switch (go()) { ${many(records, (at) => `case ${at}: p = { n: go() }; break`, "; ")}; default: p = { n: 0 } } return ${use} }`;
		const quota = 8;
		// A record that is returned is refused before the uses of the others are looked at.
		const refused = looks(join("p"), 0, quota);
		expect(looks(join("p.n"), 1, quota) - refused).toBeLessThan(records + 10 * quota);
	});
});
