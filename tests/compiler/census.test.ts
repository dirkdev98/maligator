import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { rebasePositions } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { shareVectors } from "../../src/compiler/capture-vectors.ts";
import { familyInputs } from "../../src/compiler/facts.ts";
import { gatherFirstStores } from "../../src/compiler/first-stores.ts";
import { compact, countOf, FamilyFlag, Op, toGraph } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { makeBirthsLate } from "../../src/compiler/late-births.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import { narrowSwitches } from "../../src/compiler/switches.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { repositoryRoot, sha256 } from "./program.ts";

/**
 * A family says how many of each class of operations it has, so that a pass that looks for
 * one doesn't walk a family without any. The verifier counts them by itself.
 */

type Class = keyof typeof FamilyFlag;

function family(source: string): FamilyIr {
	return analyzeModule("main.js", "dependency", source, { digest: sha256 }).family("f");
}

describe("a family tells what a pass would find in it", () => {
	test.each<readonly [counted: Class, source: string, without: string]>([
		[
			"phis",
			"function f(x, y) { return x ? x.a : y }",
			"function f(x, y) { if (x) return x.a; return y }",
		],
		[
			"branches",
			"function f(x) { return x ? x.a : x.b }",
			"function f(x) { return x.a }",
		],
		[
			"contextAccesses",
			"function f(x) { return () => ++x }",
			"function f(x) { return () => x }",
		],
		["loop", "function f(x, y) { while (x()) y() }", "function f(x, y) { if (x()) y() }"],
		[
			"handlers",
			"function f(x) { try { return x() } catch { return 1 } }",
			"function f(x) { return x() }",
		],
		[
			"await",
			"async function f(x) { await x(); return 1 }",
			"async function f(x) { return x() }",
		],
		["closures", "function f(x) { return () => x }", "function f(x) { return x }"],
		["captures", "function f(x) { return () => x }", "function f(x) { return x }"],
		["rest", "function f(...x) { return x }", "function f(x) { return x }"],
		["invocation", "function f() { return new.target }", "function f() { return this }"],
		["valueCalls", "function f(x) { return x() }", "function f(x) { return x.y() }"],
		["methodCalls", "function f(x) { return x.y() }", "function f(x) { return x() }"],
		["constructions", "function f(X) { return new X() }", "function f(X) { return X() }"],
		["objects", "function f(x) { return { x } }", "function f(x) { return [x] }"],
		["arrays", "function f(x) { return [x] }", "function f(x) { return { x } }"],
		["namedReads", "function f(x) { return x.y }", "function f(x, y) { return x[y] }"],
		["namedWrites", "function f(x) { x.y = 1 }", "function f(x, y) { x[y] = 1 }"],
		["elementReads", "function f(x, y) { return x[y] }", "function f(x) { return x.y }"],
		["elementWrites", "function f(x, y) { x[y] = 1 }", "function f(x) { x.y = 1 }"],
		["globals", "function f() { return missing }", "function f(x) { return x }"],
		[
			"moduleReads",
			"let at = 0; export function f() { return at } export const set = (x) => { at = x }",
			"let at = 0; export function f(x) { at = x } export const get = () => at",
		],
		[
			"moduleWrites",
			"let at = 0; export function f(x) { at = x } export const get = () => at",
			"let at = 0; export function f() { return at } export const set = (x) => { at = x }",
		],
		[
			"strictEquality",
			"function f(x, y) { return x === y }",
			"function f(x, y) { return x == y }",
		],
		[
			"conversions",
			"function f(x, y) { return x == y }",
			"function f(x, y) { return x === y }",
		],
		["throws", "function f(x) { return x.y }", "function f(x, y) { return x === y }"],
	])("%s", (counted, source, without) => {
		expect(countOf(family(source), FamilyFlag[counted])).toBeGreaterThan(0);
		expect(countOf(family(without), FamilyFlag[counted])).toBe(0);
	});

	test("also when a rewrite moved an operation to another class", () => {
		const compared = (literal: string) =>
			family(`function f(text, at) { return text[at] === ${literal} }`);
		const fused = compared('"*"');
		expect(countOf(fused, FamilyFlag.strictEquality)).toBe(0);
		expect(countOf(fused, FamilyFlag.elementReads)).toBeGreaterThan(0);
		// A read gives a single code unit at most, so nothing fuses with a longer text.
		expect(countOf(compared('"**"'), FamilyFlag.strictEquality)).toBe(1);
	});
});

describe("the count follows what is laid out", () => {
	const SOURCE =
		"function f(go, list) { if (go) { for (let at = 0; at < 9; at++) list[at] = [at]; } return go }";

	test("without what became unreachable", () => {
		const ir = family(SOURCE);
		for (const counted of ["loop", "phis", "elementWrites", "arrays"] as const)
			expect(countOf(ir, FamilyFlag[counted]), counted).toBeGreaterThan(0);
		const graph = toGraph(ir);
		const branch = graph.op.indexOf(Op.Branch);
		expect(ir.op[ir.a[branch]!]).toBe(Op.Param);
		// Straight to where the branch goes for a falsy value.
		graph.op[branch] = Op.Jump;
		graph.a[branch] = graph.c[branch]!;
		graph.b[branch] = 0;
		graph.c[branch] = 0;
		const straight = compact(graph);
		verifySsa(straight);
		for (const counted of ["loop", "phis", "elementWrites", "arrays"] as const)
			expect(countOf(straight, FamilyFlag[counted]), counted).toBe(0);
	});

	test("and with what a pass added", () => {
		const ir = family(SOURCE);
		const graph = toGraph(ir);
		const last = graph.blocks.findIndex((block) => graph.op[block.at(-1)!] === Op.Return);
		const body = graph.blocks[last]!;
		const value = graph.a[body.at(-1)!]!;
		for (const op of [Op.ToNumber, Op.StrictEq]) {
			graph.op.push(op);
			graph.a.push(value);
			graph.b.push(op === Op.StrictEq ? value : 0);
			graph.c.push(0);
			graph.position.push(0);
			body.splice(-1, 0, graph.op.length - 1);
		}
		const longer = compact(graph);
		verifySsa(longer);
		for (const counted of ["conversions", "strictEquality"] as const)
			expect(countOf(longer, FamilyFlag[counted]), counted).toBe(
				countOf(ir, FamilyFlag[counted]) + 1,
			);
	});
});

/** Whatever a pass reads of the operations of `ir`, searches with a method included. */
function reading(ir: FamilyIr): {
	readonly seen: FamilyIr;
	readonly reads: () => number;
} {
	let reads = 0;
	const op = new Proxy(ir.op, {
		get(target, key): unknown {
			reads++;
			const value: unknown = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { seen: { ...ir, op }, reads: () => reads };
}

test.each<readonly [string, (ir: FamilyIr) => FamilyIr]>([
	["the closures and literals to make later", makeBirthsLate],
	["the first writes to a new receiver", gatherFirstStores],
	["the comparisons of one value with integers", narrowSwitches],
	["the closures that can share a vector", shareVectors],
	["the waits of a coroutine", lowerSuspensions],
])("a function without them isn't searched for %s", (_, pass) => {
	const { seen, reads } = reading(
		family("function f(x, y) { return x ? x.a(y) + 1 : x === y }"),
	);
	expect(pass(seen)).toBe(seen);
	expect(reads()).toBe(0);
});

test.each([
	"node_modules/fresh/index.js",
	"node_modules/send/index.js",
	"tests/fixtures/express-5/app.js",
	"node_modules/marked/lib/marked.esm.js",
])("every rewrite of %s keeps count", (file) => {
	const module = analyzeModule(
		file,
		"dependency",
		readFileSync(path.join(repositoryRoot, file), "utf8"),
		{ digest: sha256 },
	);
	expect(module.outline.families.length).toBeGreaterThan(0);
	for (const summary of module.outline.families) {
		const ir = module.family(summary.name);
		verifySsa(ir);
		verifySsa(rebasePositions(ir, (offset) => offset + 1));
		verifySsa(lowerSuspensions(ir));
		// Undefined for a family that needs to know of other modules.
		const answer = familyInputs(module.outline, summary, false);
		if (answer !== undefined)
			verifySsa(planFamily(module, summary.name, answer.inputs).ir);
	}
});
