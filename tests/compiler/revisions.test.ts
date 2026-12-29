import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	checkAnswers,
	FamilyAnalysis,
	observeAnalyses,
	OptionalRevisits,
} from "../../src/compiler/analysis.ts";
import type { AnalysisReport, InPlaceReason } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { familyInputs } from "../../src/compiler/facts.ts";
import { canonicalBytes, Op, toGraph } from "../../src/compiler/ir.ts";
import type { FamilyIr, Graph } from "../../src/compiler/ir.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { planUse, repositoryRoot, revised, sha256 } from "./program.ts";

/**
 * Owner: I, answers that outlive a rewrite. A pass says what it changed, and each answer
 * that stays has to be the one that a computation from nothing gives. The checked
 * configuration, which is on in all of these, compares the two.
 */

beforeEach(() => checkAnswers(true));
afterEach(() => {
	checkAnswers(false);
	observeAnalyses(undefined);
});

const PLENTY = 10_000;

/** `f` as a revision that nothing was asked about yet. */
function family(source: string): FamilyIr {
	const module = analyzeModule("main.js", "dependency", source, { digest: sha256 });
	return revised(module.family("f"));
}

function observed(run: () => void): Array<AnalysisReport> {
	const reports: Array<AnalysisReport> = [];
	observeAnalyses((report) => reports.push(report));
	try {
		run();
	} finally {
		observeAnalyses(undefined);
	}
	return reports;
}

/** Every answer about a revision, as text that outlasts its analysis. */
function answersOf(analysis: FamilyAnalysis): Record<string, string | undefined> {
	const revisits = new OptionalRevisits(PLENTY);
	const answers = {
		phis: analysis.phis,
		uses: analysis.uses,
		takers: analysis.takers,
		blocks: analysis.blockOf,
		predecessors: analysis.predecessors,
		dominators: analysis.dominators,
		loops: analysis.loops,
		loopChecks: analysis.loopChecks,
		liveness: analysis.liveness,
		proofs: analysis.proofs,
		ownData: analysis.ownData,
		types: analysis.types,
		speculativeTypes: analysis.speculativeTypes,
		int32: analysis.int32(revisits),
		ranges: analysis.ranges(revisits),
	};
	return Object.fromEntries(
		Object.entries(answers).map(([question, answer]) => [
			question,
			JSON.stringify(answer),
		]),
	);
}

function freshAnswers(ir: FamilyIr): Record<string, string | undefined> {
	const analysis = FamilyAnalysis.begin(revised(ir), "optimize");
	const answers = answersOf(analysis);
	analysis.finish();
	return answers;
}

interface Rewrite {
	readonly next: FamilyIr;
	readonly reason: InPlaceReason;
	readonly changed: ReadonlyArray<number>;
}

/** What is known of the family that `rewrite` makes of `ir`, about which all was asked. */
function rewritten(ir: FamilyIr, { next, reason, changed }: Rewrite) {
	let answers: ReturnType<typeof answersOf> | undefined;
	const reports = observed(() => {
		const before = FamilyAnalysis.begin(ir, "optimize");
		answersOf(before);
		const after = before.replace(next, reason, changed);
		answers = answersOf(after);
		after.finish();
	});
	return { answers, report: reports.at(-1)! };
}

const LOOP = `function f(go, a, b) {
	let x = 0, y = 0;
	for (let i = 0; i < 9; i++) { go(y + 1, a + 2); x = y; y = go(i) ? 1.5 : x }
	return [x, y, a * b];
}`;

function indexWhere(ir: FamilyIr, found: (index: number) => boolean): number {
	const index = [...ir.op.keys()].findIndex(found);
	expect(index).toBeGreaterThanOrEqual(0);
	return index;
}

function numberIn(ir: FamilyIr, value: number): number {
	return indexWhere(
		ir,
		(index) => ir.op[index] === Op.Number && ir.constants[ir.a[index]!] === value,
	);
}

/** Has a number that `ir` makes be a string. */
function withText(ir: FamilyIr, value: number): Rewrite {
	const at = numberIn(ir, value);
	return {
		next: revised(ir, {
			op: ir.op.with(at, Op.String),
			a: ir.a.with(at, ir.names.length),
			names: [...ir.names, "text"],
		}),
		reason: "values",
		changed: [at],
	};
}

/** Has the sum of a parameter in `LOOP` take the counter instead. */
function withOtherOperand(ir: FamilyIr): Rewrite {
	const sum = indexWhere(
		ir,
		(index) => ir.op[index] === Op.Add && ir.op[ir.a[index]!] === Op.Param,
	);
	const counter = ir.a[ir.op.indexOf(Op.Lt)]!;
	expect(ir.op[counter]).toBe(Op.Phi);
	return {
		next: revised(ir, { a: ir.a.with(sum, counter) }),
		reason: "operands",
		changed: [sum],
	};
}

/** Has a loop in `ir` start with a parameter instead of what it had. */
function withOtherStart(ir: FamilyIr): Rewrite {
	const jump = indexWhere(ir, (index) => ir.op[index] === Op.Jump && ir.c[index]! > 0);
	return {
		next: revised(ir, {
			operands: ir.operands.with(ir.b[jump]!, ir.op.indexOf(Op.Param)),
		}),
		reason: "transfers",
		changed: [jump],
	};
}

describe("a rewrite that says what it changed leaves the answers of a fresh computation", () => {
	test.each<readonly [name: string, rewrite: (ir: FamilyIr) => Rewrite]>([
		["when an operation makes another kind of value", (ir) => withText(ir, 1.5)],
		["when an operation reads another value", withOtherOperand],
		["when a loop starts with another value", withOtherStart],
	])("%s", (_, rewrite) => {
		const ir = family(LOOP);
		const change = rewrite(ir);
		const fresh = freshAnswers(change.next);
		expect(fresh.types).not.toBe(freshAnswers(ir).types);
		const { answers, report } = rewritten(ir, change);
		expect(answers).toEqual(fresh);
		expect(report.counters.restarts.types).toBe(1);
		for (const question of ["predecessors", "dominators", "loops"] as const)
			expect(report.questions[question].computations, question).toBe(0);
	});

	test("and takes the same from a quota, wherever that runs out", () => {
		const typesWith = (quota: number, isRestart: boolean) => {
			const ir = family(LOOP);
			const { next, reason, changed } = withText(ir, 1.5);
			if (isRestart) {
				const before = FamilyAnalysis.begin(ir, "calls");
				expect(before.types).toHaveLength(ir.length);
				FamilyAnalysis.revise(ir, next, reason, changed);
			}
			const revisits = new OptionalRevisits(quota);
			const analysis = FamilyAnalysis.begin(next, "optimize", revisits);
			const types = [...analysis.types];
			analysis.finish();
			return { types, left: revisits.left };
		};
		const cost = PLENTY - typesWith(PLENTY, false).left;
		expect(cost).toBeGreaterThan(1);
		for (let quota = 0; quota <= cost + 1; quota++)
			expect(typesWith(quota, true), `with ${quota}`).toEqual(typesWith(quota, false));
	});

	test("when what an array is made with changes what its elements are expected to be", () => {
		const ir = family(
			"function f(n, i) { const bytes = new Uint8Array(n), words = new Uint16Array(n); return [bytes[i] + 1, words[i] + 1] }",
		);
		const global = indexWhere(
			ir,
			(index) => ir.op[index] === Op.Global && ir.names[ir.a[index]!] === "Uint8Array",
		);
		const next = revised(ir, {
			names: ir.names.map((name) => (name === "Uint8Array" ? "Array" : name)),
		});
		const fresh = freshAnswers(next);
		expect(fresh.speculativeTypes).not.toBe(freshAnswers(ir).speculativeTypes);
		const { answers, report } = rewritten(ir, {
			next,
			reason: "values",
			changed: [global],
		});
		expect(answers).toEqual(fresh);
		expect(report.counters.restarts.speculativeTypes).toBe(1);
	});

	test("when a branch asks for something else", () => {
		const ir = family("function f(x) { if (x === 1.5) return x + 1; return x }");
		const change = withText(ir, 1.5);
		const fresh = freshAnswers(change.next);
		expect(fresh.proofs).not.toBe(freshAnswers(ir).proofs);
		expect(fresh.types).not.toBe(freshAnswers(ir).types);
		const { answers, report } = rewritten(ir, change);
		expect(answers).toEqual(fresh);
		expect(report.questions.proofs.computations).toBe(1);
	});

	test("which keeps what branches prove when nothing they ask for changed", () => {
		const ir = family("function f(x) { if (x === 1) return x * 2; return x }");
		const at = ir.op.indexOf(Op.Mul);
		const next = revised(ir, { op: ir.op.with(at, Op.Div) });
		const { answers, report } = rewritten(ir, { next, reason: "values", changed: [at] });
		expect(answers).toEqual(freshAnswers(next));
		expect(report.questions.proofs.computations).toBe(0);
	});

	test("which keeps all of them when nothing changed", () => {
		const ir = family(LOOP);
		const { answers, report } = rewritten(ir, {
			next: revised(ir),
			reason: "values",
			changed: [],
		});
		expect(answers).toEqual(freshAnswers(ir));
		expect(report.questions.types.computations).toBe(0);
	});

	test("without looking at all the others again", () => {
		const ir = family(
			`function f(a, b) { ${"a = a * 2 + b; ".repeat(500)} return [a, 1.5] }`,
		);
		const change = withText(ir, 1.5);
		const [fresh] = observed(() => {
			freshAnswers(change.next);
		});
		const { report } = rewritten(ir, change);
		expect(report.questions.types.visits).toBeLessThan(fresh!.questions.types.visits / 2);
	});
});

describe("a new layout", () => {
	const laidOut = (ir: FamilyIr, edit: (graph: Graph) => Graph) => {
		let answers: ReturnType<typeof answersOf> | undefined;
		let next!: FamilyIr;
		const reports = observed(() => {
			const before = FamilyAnalysis.begin(ir, "optimize");
			answersOf(before);
			next = before.layOut(edit(toGraph(ir)));
			const after = before.replace(next);
			answers = answersOf(after);
			after.finish();
		});
		expect(answers).toEqual(freshAnswers(next));
		const { questions } = reports.at(-1)!;
		return { next, questions };
	};

	test("with the same edges keeps what follows from those", () => {
		const { questions } = laidOut(family(LOOP), (graph) => {
			// One more operation at the start moves every other.
			graph.op.push(Op.Undefined);
			for (const column of [graph.a, graph.b, graph.c, graph.position]) column.push(0);
			graph.blocks[0]!.unshift(graph.op.length - 1);
			return graph;
		});
		for (const question of ["predecessors", "dominators", "loops"] as const)
			expect(questions[question].computations, question).toBe(0);
		for (const question of ["uses", "phis", "blocks"] as const)
			expect(questions[question].computations, question).toBe(1);
	});

	test("with other edges doesn't", () => {
		const { questions } = laidOut(family(LOOP), (graph) => {
			const branch = graph.op.indexOf(Op.Branch);
			[graph.b[branch], graph.c[branch]] = [graph.c[branch]!, graph.b[branch]!];
			return graph;
		});
		for (const question of ["predecessors", "dominators", "loops"] as const)
			expect(questions[question].computations, question).toBe(1);
	});

	test("that takes away a test gives what it guarded all of its kinds again", () => {
		const ir = family(
			'function f(x) { if (typeof x === "number") return x + 1; return x }',
		);
		const kindsOfSum = (of: FamilyIr) =>
			(JSON.parse(freshAnswers(of).types!) as Record<number, number>)[
				of.op.indexOf(Op.Add)
			];
		expect(kindsOfSum(ir)).toBe(Type.number);
		const { next } = laidOut(ir, (graph) => {
			const test = graph.op.indexOf(Op.TypeofIs);
			graph.op[test] = Op.Not;
			return graph;
		});
		expect(kindsOfSum(next)).not.toBe(Type.number);
	});

	test("over which another one is made leaves the kinds of a computation from nothing", () => {
		const ir = family(
			'function f(x) { if (typeof x === "number") return x + 1; return x }',
		);
		const pushed = (graph: Graph) => {
			graph.op.push(Op.Undefined);
			for (const column of [graph.a, graph.b, graph.c, graph.position]) column.push(0);
			graph.blocks[0]!.unshift(graph.op.length - 1);
			return graph;
		};
		const first = FamilyAnalysis.begin(ir, "optimize");
		expect(first.types).toHaveLength(ir.length);
		// Nobody asks for the types of the revision in between.
		const second = first.replace(first.layOut(pushed(toGraph(ir))));
		const graph = pushed(toGraph(second.ir));
		graph.op[graph.op.indexOf(Op.TypeofIs)] = Op.Not;
		const third = second.replace(second.layOut(graph));
		const types = JSON.stringify(third.types);
		third.finish();
		expect(types).toBe(freshAnswers(third.ir).types);
	});

	test("finds what the graph changed when nobody says so", () => {
		const { next } = laidOut(family(LOOP), (graph) => {
			const at = graph.op.findIndex(
				(op, index) => op === Op.Number && graph.constants[graph.a[index]!] === 1.5,
			);
			graph.a[at] = graph.names.push("text") - 1;
			graph.op[at] = Op.String;
			return graph;
		});
		expect(next.op.includes(Op.String)).toBe(true);
	});

	test("with a signature gives the parameters the kinds in it", () => {
		const ir = family("function f(x) { return x + 1 }");
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		expect(analysis.types[ir.op.indexOf(Op.Add)]).not.toBe(Type.number);
		const graph: Graph = {
			...toGraph(ir),
			signature: { parameters: [Type.number], returns: 0xff },
		};
		const next = analysis.replace(analysis.layOut(graph));
		expect(next.types[next.ir.op.indexOf(Op.Add)]).toBe(Type.number);
		next.finish();
	});
});

describe("a rewrite that leaves out what it changed is refused", () => {
	const claim = (rewrite: (ir: FamilyIr) => Rewrite, claimed: Partial<Rewrite>) => () =>
		rewritten(family(LOOP), { ...rewrite(family(LOOP)), ...claimed });

	test.each<readonly [name: string, run: () => unknown, question: string]>([
		["an operation", claim((ir) => withText(ir, 1.5), { changed: [] }), "types"],
		["an operand", claim(withOtherOperand, { reason: "values" }), "uses"],
		["what a jump passes", claim(withOtherStart, { reason: "operands" }), "phis"],
		["anything at all", claim(withOtherOperand, { reason: "positions" }), "uses"],
		[
			"what a branch asks",
			() => {
				const ir = family("function f(x) { if (x === 1.5) return x + 1; return x }");
				return rewritten(ir, { ...withText(ir, 1.5), changed: [] });
			},
			"proofs",
		],
	])("%s", (_, run, question) => {
		expect(run).toThrow(`f: what a rewrite kept of ${question} no longer holds`);
	});

	test("in a layout", () => {
		const ir = family(LOOP);
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		expect(analysis.types).toHaveLength(ir.length);
		const graph = toGraph(ir);
		const at = numberIn(ir, 1.5);
		graph.a[at] = graph.names.push("text") - 1;
		graph.op[at] = Op.String;
		const next = analysis.replace(analysis.layOut(graph, undefined, []));
		expect(() => next.types).toThrow("f: what a rewrite kept of types no longer holds");
	});
});

test("types that a quota cut short go on from where every solve begins", () => {
	const ir = withText(family(LOOP), 1.5).next;
	const fresh = freshAnswers(ir);
	const [, last] = observed(() => {
		const poor = FamilyAnalysis.begin(ir, "optimize", new OptionalRevisits(0));
		expect(JSON.stringify(poor.types)).not.toBe(fresh.types);
		poor.handOver();
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		expect(JSON.stringify(analysis.types)).toBe(fresh.types);
		analysis.finish();
	});
	expect(last!.counters.restarts.types).toBe(1);
	expect(last!.rebuilt).toEqual({ question: "types", because: "too wide" });
});

describe("bounds that an earlier consumer left cost a later one what finding them does", () => {
	const ir = family(
		"function f(go) { let x = 0, y = 0; while (go()) { while (go()) y = -x; x = x * 2 + 0.5; for (let i = 0; i < 9; i++) go(i, y * 2) } return y }",
	);
	/** What a consumer with `quota` finds and has left after one with `earlier`. */
	const ask = (quota: number, end: "handOver" | "finish", earlier = PLENTY) => {
		const of = revised(ir);
		const first = FamilyAnalysis.begin(of, "arm64");
		const spent = new OptionalRevisits(earlier);
		first.int32(spent);
		first.ranges(spent);
		first[end]();
		const revisits = new OptionalRevisits(quota);
		const second = FamilyAnalysis.begin(of, "x64");
		const int32 = [...second.int32(revisits)];
		const ranges = JSON.stringify(second.ranges(revisits));
		second.finish();
		return { int32, ranges, left: revisits.left };
	};
	const cost = PLENTY - ask(PLENTY, "finish").left;

	test("which is more than nothing here", () => expect(cost).toBeGreaterThan(1));

	test("whatever that one has to spend", () => {
		for (let quota = 0; quota <= cost + 1; quota++)
			expect(ask(quota, "handOver"), `with ${quota}`).toEqual(ask(quota, "finish"));
	});

	test("and are found again when the earlier one couldn't pay for all of them", () => {
		expect(ask(PLENTY, "handOver", 0)).toEqual(ask(PLENTY, "finish"));
		const computed = (earlier: number) => {
			const reports = observed(() => ask(PLENTY, "handOver", earlier));
			const { int32, ranges } = reports.at(-1)!.questions;
			return [int32.computations, ranges.computations];
		};
		expect(computed(PLENTY)).toEqual([0, 0]);
		expect(computed(0)).toEqual([0, 1]);
	});
});

describe("the accesses that reach an own data property", () => {
	/** The names that `f` reads and writes in one of those, in order. */
	const ownIn = (ir: FamilyIr, consumer: "optimize" | "arm64" = "arm64") => {
		const analysis = FamilyAnalysis.begin(ir, consumer);
		const names = Array.from(analysis.ownData, (index) => ir.names[ir.b[index]!]);
		analysis.finish();
		return names;
	};

	test.each([
		["one that a literal has", "const p = { a: 1 }; p.a = x; g(p)", ["a"]],
		[
			"one that every object there has",
			"const p = x ? { a: 1 } : { b: 2, a: 3 }; p.a = x; g(p)",
			["a"],
		],
		["none that it doesn't have", "const p = { a: x }; p.b = x; g(p)", []],
		["none that is an accessor", "const p = { get a() { return x } }; p.a = x; g(p)", []],
		["none once other code had the object", "const p = { a: x }; g(p); p.a = x", []],
		["none once other code ran", "const p = { a: x }; g(1); p.a = x; g(p)", []],
		["none of an object from elsewhere", "x.a = 1; g(x.a)", []],
	])("are %s", (_, body, names) => {
		expect(ownIn(family(`function f(x, g) { ${body}; return g }`))).toEqual(names);
	});

	const SOURCE = "function f(x, g) { const p = { a: 1 }; p.a = x; g(p); return x }";

	test("go from the pass that proves them to code generation", () => {
		const reports = observed(() => {
			const ir = analyzeModule("main.js", "dependency", SOURCE, {
				digest: sha256,
			}).family("f");
			expect(ownIn(ir)).toEqual(["a"]);
		});
		expect(reports.at(-1)!.consumer).toBe("arm64");
		expect(reports.at(-1)!.questions.ownData).toMatchObject({ computations: 0 });
	});

	test("are found again after a rewrite", () => {
		const ir = family(SOURCE);
		const global = numberIn(ir, 1);
		const { answers, report } = rewritten(ir, {
			next: revised(ir, { constants: ir.constants.with(ir.a[global]!, 2) }),
			reason: "values",
			changed: [global],
		});
		expect(answers!.ownData).toBe(freshAnswers(ir).ownData);
		expect(report.questions.ownData.computations).toBe(1);
	});
});

test("a family that was verified between two stages has its dominator tree", () => {
	const ir = family(LOOP);
	const fresh = freshAnswers(ir);
	const reports = observed(() => {
		FamilyAnalysis.verify(ir);
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		expect(JSON.stringify(analysis.dominators)).toBe(fresh.dominators);
		analysis.finish();
	});
	expect(reports.at(-1)!.questions.dominators.computations).toBe(0);
});

describe("each pass says all that it changed", () => {
	/** Runs `plan` with every kept answer compared, and once more without. */
	const expectSame = (plan: () => FamilyIr) => {
		const checked = canonicalBytes(plan());
		checkAnswers(false);
		expect(canonicalBytes(plan())).toEqual(checked);
		checkAnswers(true);
	};

	test.each([
		[
			"that folds a constant and drops the way it doesn't take",
			"export function use(a, b) { const off = false; let t = a; for (let i = 0; i < 9; i++) t = off ? b : t + 1; return +t }",
		],
		[
			"that fuses reads of code units",
			'export function use(text, n) { let i = 0; while (text[i] === " ") i = i + n; return i }',
		],
		[
			"that counts the keys of an object",
			"export function use(x) { let n = 0; for (const key of Object.keys(x)) n += x[key]; return n }",
		],
		[
			"that takes a private record apart",
			"export function use(n) { const p = { x: 0, y: 1 }; for (let i = 0; i < n; i++) { p.x += p.y; p.y = i } return p.x }",
		],
		[
			"that makes an object where something first needs it",
			"export function use(x, y, debug, observe) { const p = { x }; p.x = y; if (debug) return observe(p); return p.x }",
		],
		[
			"that makes a closure where something first needs it",
			"export function use(a, flag, observe) { const f = () => a; if (flag) observe(f, 1); return a }",
		],
		[
			"that has closures share a vector",
			"export function use(a, b, go) { for (let i = 0; i < 9; i++) go(i); return [() => a, () => b, () => a + b] }",
		],
		[
			"that puts the first writes to a new object together",
			"class Pair { constructor(x) { this.a = x; this.b = [x]; this.c = 1 } } export function use(x) { return new Pair(x) }",
		],
		[
			"that narrows a switch",
			`export function use(x, n) { for (let i = 0; i < n; i++) switch (x(i)) { ${Array.from({ length: 9 }, (_, at) => `case ${at}: return "${at}!";`).join(" ")} } }`,
		],
		[
			"that lowers a suspension",
			"export async function use(go, x) { let n = 0; while (await go(n)) { n = n * 2 + 1; x = [x] } return [n, x] }",
		],
		[
			"that puts the body of a function where it was called",
			"const twice = (v) => v * 2; export function use(n) { let sum = 0; for (let i = 0; i < n; i++) sum += twice(i); return sum }",
		],
	])("%s", (_, source) => {
		expectSame(() => planUse({ "main.js": source }).ir);
	});

	// Only a program that can replace `Math.sqrt` reads it where it is called.
	test("that fuses Math calls", () => {
		const source =
			"export function use(n) { let sum = 0; for (let i = 0; i < n; i++) sum += Math.sqrt(i) + Math.max(sum, i); return sum }";
		expectSame(() => planUse({ "main.js": source }, { mutablePrimordials: true }).ir);
	});

	test.each([
		"node_modules/fresh/index.js",
		"node_modules/send/index.js",
		"tests/fixtures/express-5/app.js",
		"node_modules/marked/lib/marked.esm.js",
	])("in the functions of %s", (file) => {
		const text = readFileSync(path.join(repositoryRoot, file), "utf8");
		const planned = () => {
			const module = analyzeModule(file, "dependency", text, { digest: sha256 });
			return module.outline.families.flatMap((summary) => {
				// Undefined for a family that needs to know of other modules.
				const answer = familyInputs(module.outline, summary, false);
				return answer === undefined
					? []
					: [sha256(canonicalBytes(planFamily(module, summary.name, answer.inputs).ir))];
			});
		};
		const checked = planned();
		expect(checked.length).toBeGreaterThan(0);
		checkAnswers(false);
		expect(planned()).toEqual(checked);
	});
});
