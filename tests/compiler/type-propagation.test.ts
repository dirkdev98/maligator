import { describe, expect, test } from "vitest";
import { FamilyAnalysis, observeAnalyses } from "../../src/compiler/analysis.ts";
import type { AnalysisReport } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/compile.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import { inferInt32, Type } from "../../src/compiler/types.ts";
import { sha256, watched } from "./program.ts";
import { solvedInt32, solvedTypes } from "./type-oracle.ts";

/**
 * Owner: I, types updated from changed definitions. Every operation is evaluated once, in
 * order, and after that only where a type arrived that was not known yet: a loop's phi, a
 * restored slot, and what reads those. The answer stays that of the full solver.
 */

function family(source: string): FamilyIr {
	const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
	return lowerSuspensions(module.family("f"));
}

interface Solved {
	readonly types: Uint8Array;
	readonly speculativeTypes: Uint8Array;
	/** What solving `types` looked at after evaluating every operation and loop once. */
	readonly revisits: number;
}

/** How many values the jumps pass, those back to a loop's start counted twice. */
function passedOnce(ir: FamilyIr): number {
	let passed = 0;
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump) continue;
		passed += ir.a[last]! <= block ? 2 * ir.c[last]! : ir.c[last]!;
	}
	return passed;
}

function solve(ir: FamilyIr): Solved {
	const reports: Array<AnalysisReport> = [];
	observeAnalyses((report) => reports.push(report));
	try {
		const analysis = FamilyAnalysis.begin({ ...ir }, "arm64");
		const types = analysis.types.slice();
		const speculativeTypes = analysis.speculativeTypes.slice();
		analysis.finish();
		// A resumable body is also searched for what it saves and for what it restores.
		const walks = ir.op[0] === Op.Resuming ? 3 : 1;
		const emptyList = 1;
		const once = walks * ir.length + ir.blocks + passedOnce(ir) + emptyList;
		return {
			types,
			speculativeTypes,
			revisits: reports[0]!.questions.types.visits - once,
		};
	} finally {
		observeAnalyses(undefined);
	}
}

/** The type of what `f` returns last. */
function returned(ir: FamilyIr, types: Uint8Array): number {
	return types[ir.a[ir.op.lastIndexOf(Op.Return)]!]!;
}

/** The types of the slots that a resumption restores. */
function restored(ir: FamilyIr, types: Uint8Array): Array<number> {
	return [...types].filter((_, index) => ir.op[index] === Op.Restore);
}

function expectFullSolution(ir: FamilyIr, { types, speculativeTypes }: Solved): void {
	expect([...types]).toEqual([...solvedTypes(ir)]);
	expect([...speculativeTypes]).toEqual([...solvedTypes(ir, true)]);
}

const LATE = "let x = 0; let y = 0; while (go()) { y = x; x = 'late' }";

describe("a type that arrives late reaches what reads it", () => {
	test.each<readonly [name: string, source: string, kinds: number]>([
		[
			"through the phi of a loop",
			`function f(go) { ${LATE} return x }`,
			Type.number | Type.string,
		],
		[
			"through a second phi that copies the first",
			`function f(go) { ${LATE} return y }`,
			Type.number | Type.string,
		],
		[
			"through the phi of an outer loop into the inner one",
			"function f(go) { let x = 0, y = 0; while (go()) { while (go()) y = x; x = 'late' } return y }",
			Type.number | Type.string,
		],
		[
			"through arithmetic on a phi",
			"function f(go) { let x = 0, y = 0; while (go()) { y = -x; x = 1n } return y }",
			Type.number | Type.bigint,
		],
		[
			"through the update of a counter",
			"function f(go) { let x = 0, y = 0; while (go()) { y = x; y++; x = 1n } return y }",
			Type.number | Type.bigint,
		],
	])("%s", (_, source, kinds) => {
		const ir = family(source);
		const solved = solve(ir);
		expect(returned(ir, solved.types)).toBe(kinds);
		expect(solved.revisits).toBeGreaterThan(0);
		expectFullSolution(ir, solved);
	});

	test.each([
		[
			"that a loop suspends in",
			"function* f(go) { let x = 0; while (go()) { yield 1; go(x); x = 'late' } }",
		],
		[
			"that an await saves after the loop",
			"async function f(go) { let x = 0; while (go()) x = 'late'; await go; return x }",
		],
	])("through a slot %s", (_, source) => {
		const ir = family(source);
		const solved = solve(ir);
		expect(restored(ir, solved.types)).toContain(Type.number | Type.string);
		expect(solved.revisits).toBeGreaterThan(0);
		expectFullSolution(ir, solved);
	});
});

test.each([
	["without a loop", "function f(a) { let x = 0; if (a) x = 'b'; return -x }"],
	[
		"when a loop only makes types it started with",
		"function f(n) { let x = 0; for (let i = 0; i < n; i++) x += i; return x }",
	],
])("nothing is evaluated twice %s", (_, source) => {
	const ir = family(source);
	const solved = solve(ir);
	expect(solved.revisits).toBe(0);
	expectFullSolution(ir, solved);
});

describe("code that reads nothing of a late type is not evaluated again", () => {
	const region = (statements: number) =>
		`let z = +a; ${"z = z * 2 - a; ".repeat(statements)} go(z);`;
	test.each<readonly [where: string, source: (region: string) => string]>([
		["before the loop", (code) => `function f(go, a) { ${code} ${LATE} return -y }`],
		["after the loop", (code) => `function f(go, a) { ${LATE} ${code} return -y }`],
		[
			"in a loop of its own",
			(code) => `function f(go, a) { ${LATE} while (go()) { ${code} } return -y }`,
		],
	])("%s", (_, source) => {
		const small = family(source(region(1)));
		const large = family(source(region(1000)));
		const solved = solve(large);
		// The list has a word for every 32 operations, and each round may pass all of them.
		const rounds = 4;
		expect(large.length - small.length).toBeGreaterThan(2000);
		expect(solved.revisits - solve(small).revisits).toBeLessThanOrEqual(
			(rounds * (large.length - small.length)) / 32,
		);
		expectFullSolution(large, solved);
	});
});

test("a guess about a call widens only the types that assume nothing", () => {
	const ir = family(
		"function f(go, a) { let x = 0, y = 0; while (go()) { y = x; x = Math.abs(a) } return y }",
	);
	const solved = solve(ir);
	expect(returned(ir, solved.speculativeTypes)).toBe(Type.number);
	expect(returned(ir, solved.types) & Type.string).toBe(Type.string);
	expectFullSolution(ir, solved);
});

describe("a value that is no int32 stops the speculation on what reads it", () => {
	/** What is speculated int32 in `ir`, and how often that looked at an operation. */
	const speculate = (ir: FamilyIr) => {
		let looks = 0;
		const op = watched(ir.op, () => looks++);
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		const int32 = inferInt32({ ...ir, op }, analysis).slice();
		analysis.finish();
		return { int32, looks };
	};

	test("in a loop, and leaves the loop's counter alone", () => {
		const ir = family(
			"function f(n) { let i = 0, x = 0; for (; i < n; i++) x = x * 2 + 0.5; return x - i }",
		);
		const { int32 } = speculate(ir);
		expect([...int32]).toEqual([...solvedInt32(ir)]);
		const phis = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Phi);
		expect(phis.map((phi) => int32[phi]).toSorted()).toEqual([0, 1]);
	});

	test("without another sweep for every variable it passes through", () => {
		const names = Array.from({ length: 50 }, (_, index) => `v${index}`);
		const ir = family(
			`function f(go) { let ${names.map((name) => `${name} = 0`).join()}; while (go()) { ${names
				.map((name, index) => `${name} = ${names[index + 1] ?? 0.5};`)
				.join(" ")} } return ${names.join(" + ")} }`,
		);
		const { int32, looks } = speculate(ir);
		expect([...int32]).toEqual([...solvedInt32(ir)]);
		expect(looks).toBeLessThan(5 * ir.length);
	});
});

describe("a change that one variable hands to the next in every round follows that variable alone", () => {
	/** Variables that take each other's value in a loop, the last one something else. */
	const shifted = (count: number, late: string, kind = "function") => {
		const names = Array.from({ length: count }, (_, index) => `v${index}`);
		return family(
			`${kind} f(go) { let ${names.map((name) => `${name} = 0`).join()}; while (go()) { ${
				kind === "function" ? "" : "yield 1;"
			} ${names.map((name, index) => `${name} = ${names[index + 1] ?? late};`).join(" ")} } return ${names.join(" + ")} }`,
		);
	};
	/** How often `answer` reads an operation of `ir` or what one passes on. */
	const looksOf = (
		ir: FamilyIr,
		answer: (ir: FamilyIr, analysis: FamilyAnalysis) => void,
	) => {
		let looks = 0;
		const look = () => looks++;
		const seen = {
			...ir,
			op: watched(ir.op, look),
			operands: watched(ir.operands, look),
		};
		const analysis = FamilyAnalysis.begin(seen, "arm64");
		answer(seen, analysis);
		analysis.finish();
		return looks;
	};

	test.each<
		readonly [
			name: string,
			late: string,
			kind: string,
			answer: (ir: FamilyIr, analysis: FamilyAnalysis) => void,
		]
	>([
		["for its type", "'late'", "function", (_, analysis) => analysis.types],
		["for its type across a yield", "'late'", "function*", (_, { types }) => types],
		["for int32", "0.5", "function", (ir, analysis) => inferInt32(ir, analysis)],
	])("%s", (_, late, kind, answer) => {
		const [half, whole] = [100, 200].map((count) => shifted(count, late, kind));
		expect(looksOf(whole!, answer)).toBeLessThan(2.5 * looksOf(half!, answer));
		expectFullSolution(whole!, solve(whole!));
		const analysis = FamilyAnalysis.begin(whole!, "arm64");
		const int32 = [...inferInt32(whole!, analysis)];
		analysis.finish();
		expect(int32).toEqual([...solvedInt32(whole!)]);
	});
});
