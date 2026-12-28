import { expect, test } from "vitest";
import { FamilyAnalysis, OptionalRevisits } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { BUILTINS } from "../../src/compiler/builtins.ts";
import { familyIr, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { Operand } from "../../src/compiler/runtime-operations.ts";
import { Fate } from "../../src/compiler/value-answers.ts";
import { sha256, watched } from "./program.ts";

function family(body: string): FamilyIr {
	return analyzeModule("main.js", "dependency", body, { digest: sha256 }).family("f");
}

function arrayResult(ir: FamilyIr): number {
	const result = ir.a[ir.op.indexOf(Op.Return)]!;
	expect(ir.op[result]).toBe(Op.Array);
	return ir.operands[ir.b[result]!]!;
}

test("a join names a parameter and a call result as distinct sources", () => {
	const ir = family(`export function f(flag, input, fallback) {
		const value = flag ? input : fallback();
		return [value];
	}`);
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const answer = analysis.sources.of(arrayResult(ir));
	analysis.finish();
	expect(answer.unknown).toBe(false);
	expect(answer.members.map(({ kind }) => kind).sort()).toEqual(["call", "parameter"]);
});

test("an opaque element read leaves a known alternative available only for a guard", () => {
	const ir = family(`export function f(flag, input, key) {
		const value = flag ? input : input[key];
		return [value];
	}`);
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const answer = analysis.sources.of(arrayResult(ir));
	analysis.finish();
	expect(answer.unknown).toBe(true);
	expect(answer.members).toMatchObject([{ kind: "parameter", parameter: 1 }]);
});

test("a loop-carried name has the sources that enter or update it", () => {
	const ir = family(`export function f(n, first, next, changes) {
		let value = first;
		while (n-- > 0) if (changes()) value = next;
		return [value];
	}`);
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const answer = analysis.sources.of(arrayResult(ir));
	analysis.finish();
	expect(answer.unknown).toBe(false);
	expect(answer.members).toMatchObject([
		{ kind: "parameter", parameter: 1 },
		{ kind: "parameter", parameter: 2 },
	]);
});

test("a closure vector identifies the value it captured in its maker", () => {
	const ir = family("export function f(value) { return () => value; }");
	const closure = ir.op.indexOf(Op.Closure);
	const store = ir.op.indexOf(Op.CaptureStore);
	const binding = ir.bindings[ir.a[store]!]!;
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const captured = analysis.sources.captureAt(ir.b[closure]!, binding);
	analysis.finish();
	expect(captured).toMatchObject({ site: store, value: ir.op.indexOf(Op.Param) });
});

test("a record used on both sides of a store is written and retained", () => {
	const ir = family("export function f(value) { value.x = value; return value; }");
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const param = ir.op.indexOf(Op.Param);
	const store = ir.op.indexOf(Op.SetNamed);
	const uses = [...analysis.fates.of(param)].filter(({ site }) => site === store);
	analysis.finish();
	expect(uses).toMatchObject([
		{ slot: "a", flags: Fate.write, name: "x" },
		{ slot: "c", flags: Fate.keeps },
	]);
});

test("a fate lookup reads each use site once and reuses the result", () => {
	const positions = Array.from({ length: 9 }, (_, at) => at * 2);
	const argumentsList = positions.map(() => "value, other").join(", ");
	const ir = family(`export function f(value, other, call) {
		return [value.x, call(${argumentsList})];
	}`);
	const value = ir.op.indexOf(Op.Param);
	const member = ir.op.indexOf(Op.GetNamed);
	const call = ir.op.indexOf(Op.CallValue);
	const reads: Array<number> = [];
	const analysis = FamilyAnalysis.begin(
		{ ...ir, op: watched(ir.op, (site) => reads.push(site)) },
		"calls",
	);
	const { fates } = analysis;
	reads.length = 0;
	const first = [...fates.of(value)];
	const coldReads = reads.splice(0);
	const again = [...fates.of(value)];
	analysis.finish();
	expect(coldReads).toEqual([member, call]);
	expect(reads).toEqual([]);
	expect(
		first.filter(({ site }) => site === call).map(({ argument }) => argument),
	).toEqual(positions);
	expect(again).toEqual(first);
});

test("loose equality can convert an object where strict equality observes it", () => {
	const ir = family("export function f(value) { return [value === 1, value == 1]; }");
	const analysis = FamilyAnalysis.begin(ir, "calls");
	const uses = [...analysis.fates.of(ir.op.indexOf(Op.Param))];
	analysis.finish();
	const strict = uses.find(({ site }) => ir.op[site] === Op.StrictEq);
	const loose = uses.find(({ site }) => ir.op[site] === Op.Eq);
	expect(strict?.flags).toBe(Fate.identity);
	expect(loose?.flags).toBe(Fate.identity | Fate.converts);
});

test("a fate answer can first follow a phi after its producer finishes", () => {
	const ir = family("export function f(test, x, y) { return [test ? x : y]; }");
	const other = family("export function f(a) { return [a, a, a, a]; }");
	const value = ir.op.findIndex((op, site) => op === Op.Param && ir.a[site] === 1);
	const producer = FamilyAnalysis.begin(ir, "calls");
	const answer = FamilyAnalysis.answer(ir, "calls", "fates");
	producer.finish();

	const unrelated = FamilyAnalysis.begin(other, "optimize");
	expect(unrelated.uses.users.length).toBeGreaterThan(0);
	expect([...answer.takers(value)]).toEqual([arrayResult(ir)]);
	unrelated.finish();
});

test("a builtin that reads its receiver does not retain it", () => {
	const ir = family("export function f(value, callback) { return callback(value); }");
	const call = ir.op.indexOf(Op.CallValue);
	const op = ir.op.slice();
	const a = ir.a.slice();
	op[call] = Op.BuiltinCall;
	a[call] = BUILTINS.findIndex(
		({ owner, name }) => owner === "String.prototype" && name === "toString",
	);
	const direct = familyIr(ir, { ...ir, op, a });
	const analysis = FamilyAnalysis.begin(direct, "calls");
	const use = [...analysis.fates.of(direct.operands[direct.b[call]!]!)].find(
		({ site }) => site === call,
	);
	analysis.finish();
	expect(use?.operand).toBe(Operand.reads);
	expect(use?.flags).toBe(Fate.builtin);
});

test("an operand edit invalidates cached retention", () => {
	const ir = family("export function f(value, other) { value.x = other; return value; }");
	const initial = FamilyAnalysis.begin(ir, "calls");
	const param = ir.op.indexOf(Op.Param);
	const store = ir.op.indexOf(Op.SetNamed);
	expect(
		[...initial.fates.of(param)].some(({ flags }) => (flags & Fate.keeps) !== 0),
	).toBe(false);
	const c = ir.c.slice();
	c[store] = param;
	const edited = initial.replace({ ...ir, c }, "operands");
	const uses = [...edited.fates.of(param)];
	edited.finish();
	expect(uses).toContainEqual(
		expect.objectContaining({ site: store, slot: "c", flags: Fate.keeps }),
	);
});

test("reusing a source answer costs the same optional revisits", () => {
	const ir = family(`export function f(flag, input, fallback) {
		const value = flag ? input : fallback();
		return [value];
	}`);
	const cold = FamilyAnalysis.begin({ ...ir }, "calls");
	const value = arrayResult(ir);
	const enough = new OptionalRevisits(2);
	expect(cold.sources.of(value, enough)?.members).toHaveLength(2);
	expect(enough.left).toBe(0);
	const narrow = new OptionalRevisits(1);
	expect(cold.sources.of(value, narrow)).toBeUndefined();
	cold.finish();
});
