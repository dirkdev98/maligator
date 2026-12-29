import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	FamilyAnalysis,
	observeAnalyses,
	OptionalRevisits,
	rebasePositions,
} from "../../src/compiler/analysis.ts";
import type {
	AnalysisConsumer,
	AnalysisReport,
	Question,
} from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { AnalyzedModule } from "../../src/compiler/analyzed-module.ts";
import * as arm64Target from "../../src/compiler/arm64/target.ts";
import { describeCalls } from "../../src/compiler/calls.ts";
import { GUARDED_READ_BYTES } from "../../src/compiler/code-size.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import type { TargetOptions } from "../../src/compiler/compile.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import {
	canonicalBytes,
	compact,
	COPIED_POSITIONS,
	FamilyFlag,
	forEachValueOperand,
	isConstant,
	NO_SOURCE,
	Op,
	PLACED_POSITIONS,
	OP_NAMES,
	successors,
	toGraph,
} from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { forEachLiveIn, markedLiveIn } from "../../src/compiler/liveness.ts";
import { optimize } from "../../src/compiler/optimize.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { lowerSuspensions } from "../../src/compiler/suspend.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { repositoryRoot, sha256 } from "./program.ts";
import { solvedInt32, solvedRanges, solvedTypes } from "./type-oracle.ts";

const ARM64 = { arch: "arm64", minimumOs: "15.0", sdk: "15.0" } as const;

afterEach(() => observeAnalyses(undefined));

/** With `mutablePrimordials`, a call of a `Math` function is a guess. */
function lower(source: string, mutablePrimordials = false): AnalyzedModule {
	return analyzeModule("main.js", "dependency", source, {
		digest: sha256,
		mutablePrimordials,
	});
}

function emit(module: AnalyzedModule, name: string): Uint8Array {
	const summary = module.outline.families.find((entry) => entry.name === name)!;
	const { inputs } = familyInputs(module.outline, summary, false)!;
	return emitFamily(module, name, inputs, ARM64).object;
}

/** A function whose closure needs more slots than an instruction can reach. */
const CAPTURED = Array.from({ length: 4_200 }, (_, index) => `v${index}`);
const UNSUPPORTED = `export function wide([${CAPTURED.join()}]) { return () => [${CAPTURED.join()}] }`;

function family(source: string, name = "f"): FamilyIr {
	return lower(source).family(name);
}

/** The same operations as a revision that no earlier consumer left answers for. */
function unanswered(ir: FamilyIr): FamilyIr {
	return { ...ir };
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

function computations(
	reports: ReadonlyArray<AnalysisReport>,
	question: Question,
): number {
	return reports.reduce(
		(total, report) => total + report.questions[question].computations,
		0,
	);
}

/** How often optimizing `f`, from its source on, solves types. */
function optimizerSolves(source: string): number {
	return computations(
		observed(() => family(source)).filter(({ consumer }) => consumer === "optimize"),
		"types",
	);
}

function opNames(ir: FamilyIr): Array<string> {
	return Array.from(ir.op, (op) => OP_NAMES[op]!);
}

/** The users of each value by a walk that knows nothing of the columns. */
function walkedUses(ir: FamilyIr): Array<Array<number>> {
	const uses = Array.from({ length: ir.length }, (): Array<number> => []);
	for (let index = 0; index < ir.length; index++)
		forEachValueOperand(ir, index, (value) => uses[value]!.push(index));
	return uses;
}

/** Each phi's inputs and the jumps that pass them, read from the jumps in layout order. */
function walkedPhis(ir: FamilyIr): Array<Array<[value: number, jump: number]>> {
	const inputs = Array.from({ length: ir.length }, (): Array<[number, number]> => []);
	for (let jump = 0; jump < ir.length; jump++)
		if (ir.op[jump] === Op.Jump)
			for (let entry = 0; entry < ir.c[jump]!; entry++)
				inputs[ir.blockStart[ir.a[jump]!]! + entry]!.push([
					ir.operands[ir.b[jump]! + entry]!,
					jump,
				]);
	return inputs;
}

function columnUses(analysis: FamilyAnalysis): Array<Array<number>> {
	const { userStart, users } = analysis.uses;
	return Array.from({ length: analysis.ir.length }, (_, value) => [
		...users.subarray(userStart[value], userStart[value + 1]),
	]);
}

function columnPhis(analysis: FamilyAnalysis): Array<Array<[number, number]>> {
	const { phiStart, phiValues, phiJumps } = analysis.phis;
	return Array.from({ length: analysis.ir.length }, (_, value) =>
		Array.from(
			{ length: (phiStart[value + 1] ?? 0) - (phiStart[value] ?? 0) },
			(__, entry) => [
				phiValues[phiStart[value]! + entry]!,
				phiJumps[phiStart[value]! + entry]!,
			],
		),
	);
}

/** `ir` with its first operation `from` replaced by one that reads `a`. */
function replaced(ir: FamilyIr, from: number, to: number, a: number): FamilyIr {
	const at = ir.op.indexOf(from);
	const op = Uint8Array.from(ir.op);
	const columnA = Int32Array.from(ir.a);
	op[at] = to;
	columnA[at] = a;
	return { ...ir, op, a: columnA };
}

/** `ir` with `count` more operations that nothing reads in its last block. */
function lengthened(ir: FamilyIr, count: number): FamilyIr {
	const length = ir.length + count;
	const longer = <Column extends Uint8Array | Int32Array>(from: Column, to: Column) => {
		to.set(from.subarray(0, -1));
		to[length - 1] = from.at(-1)!;
		return to;
	};
	const column = (from: Int32Array) => longer(from, new Int32Array(length));
	return {
		...ir,
		length,
		op: longer(ir.op, new Uint8Array(length).fill(Op.Undefined)),
		a: column(ir.a),
		b: column(ir.b),
		c: column(ir.c),
		position: column(ir.position),
		blockStart: ir.blockStart.with(-1, length),
	};
}

describe("types are solved on first use", () => {
	test.each([
		["an indexed read", "function f(a, i) { return a[i] }", 0],
		[
			"an indexed read through locals",
			"function f(list, key) { const item = list[key]; return item }",
			0,
		],
		["a read compared with two units", 'function f(a, i) { return a[i] === "**" }', 0],
		[
			"a read compared with an isolated surrogate",
			'function f(a, i) { return a[i] === "\\ud83d" }',
			0,
		],
		["a read compared loosely", 'function f(a, i) { return a[i] == "*" }', 0],
		["a numeric conversion", "function f(x) { return +x }", 1],
		["a numeric update", "function f(x) { x++; return x }", 1],
		["a template", "function f(x) { return `<${x}>` }", 1],
		["an unread concatenation", "function f(x) { typeof x + typeof f; return x }", 1],
	])("%s", (_, source, solves) => {
		expect(optimizerSolves(source)).toBe(solves);
	});

	test.each([
		["with the literal last", 'function f(a, i) { return a[i] === "*" }', "UnitEq", 1],
		["with the literal first", 'function f(a, i) { return "*" !== a[i] }', "UnitNe", 1],
		[
			// The rewrite before the fusion asks as well, whether adding to `i` can run code.
			"in a scanning loop",
			'function f(text, n) { let i = 0; while (text[i] === " ") i = i + n; return i }',
			"UnitEq",
			1,
		],
	])(
		"a character comparison %s solves once per revision and keeps the element read",
		(_, source, test, solves) => {
			expect(optimizerSolves(source)).toBe(solves);
			expect(opNames(family(source))).toEqual(
				expect.arrayContaining(["CodeUnit", "UnitElement", test]),
			);
		},
	);
});

describe("one computation serves every reader of a revision", () => {
	test("several conversions share the rewrite's solve", () => {
		const [first] = observed(() =>
			family("function f(x, y) { x++; y++; return `${+x}, ${+y}` }"),
		);
		expect(first!.questions.types.computations).toBe(1);
		expect(first!.questions.types.requests).toBeGreaterThan(1);
	});

	test("a fusion that changes nothing leaves its columns to the next one", () => {
		// `Math.hypot` is no intrinsic, so the `Math` pass asks and then declines.
		const reports = observed(() =>
			family('function f(a, i) { Math.hypot(i); return a[i] === "*" }'),
		);
		const asked = reports.find((report) => report.questions.types.computations > 0)!;
		expect(
			Object.values(asked.questions).some(
				({ requests, computations }) => requests > 1 && computations === 1,
			),
		).toBe(true);
		for (const { questions } of reports)
			for (const { computations: count } of Object.values(questions))
				expect(count).toBeLessThanOrEqual(1);
	});

	test("arm64 solves speculative types only for a body that guesses a result", () => {
		const emitted = (source: string) => {
			const module = lower(source, true);
			const summary = module.outline.families.find((entry) => entry.name === "f")!;
			const reports = observed(() => {
				emitFamily(
					module,
					"f",
					familyInputs(module.outline, summary, false)!.inputs,
					ARM64,
				);
			});
			return computations(reports, "speculativeTypes");
		};
		expect(emitted("export function f(x) { return x * 2 }")).toBe(0);
		expect(emitted("export function f(x) { return Math.sqrt(x) * 2 }")).toBe(1);
	});
});

describe("a revision that reaches the next consumer unchanged keeps its answers", () => {
	const X64: TargetOptions = { arch: "x86-64" };
	const emit = (module: AnalyzedModule, name: string, target: TargetOptions) => {
		const summary = module.outline.families.find((entry) => entry.name === name)!;
		return sha256(
			emitFamily(
				module,
				name,
				familyInputs(module.outline, summary, false)!.inputs,
				target,
			).object,
		);
	};
	/** How often each question that two consumers of `ir` asked was computed. */
	const sharedComputations = (reports: ReadonlyArray<AnalysisReport>, ir: FamilyIr) => {
		const consumers = reports.filter((report) => report.ir === ir);
		return (Object.keys(consumers[0]!.questions) as Array<Question>)
			.filter(
				(question) =>
					consumers.filter((report) => report.questions[question].requests > 0).length >
					1,
			)
			.map((question) => computations(consumers, question));
	};
	/** Whether a consumer asked who reads the values of `ir`, and how often it worked that out. */
	const usesOf = (
		reports: ReadonlyArray<AnalysisReport>,
		ir: FamilyIr,
		consumer: AnalysisConsumer,
	) => {
		const own = reports.filter(
			(report) => report.ir === ir && report.consumer === consumer,
		);
		return {
			asked: own.some(({ questions }) => questions.uses.requests > 0),
			computations: computations(own, "uses"),
		};
	};
	test("linking a call keeps the answers about its operands and drops those about its result", () => {
		const module = lower(
			"class Store { size() { return 4 } } const store = new Store(); export function f(x) { return [x, store.size() + 1] }",
		);
		const summary = module.outline.families.find((entry) => entry.name === "f")!;
		const { ir } = planFamily(
			module,
			"f",
			familyInputs(module.outline, summary, false)!.inputs,
		);
		expect(solvedTypes(ir, true)).not.toEqual(solvedTypes(module.family("f"), true));
		const linked = FamilyAnalysis.begin(ir, "arm64");
		expect(columnUses(linked)).toEqual(walkedUses(ir));
		expect(columnPhis(linked)).toEqual(walkedPhis(ir));
		expect([...linked.types]).toEqual([...solvedTypes(ir)]);
		expect([...linked.speculativeTypes]).toEqual([...solvedTypes(ir, true)]);
		linked.finish();
	});

	// `Math.hypot` is no intrinsic, so the last pass asks about `f` and then declines.
	const SOURCE =
		"export function f(x) { return Math.hypot(x + x) } export function g(x) { return [x] }";

	test.each([
		["arm64", "f directly", ["f"], ARM64],
		["arm64", "f after another family", ["g", "f"], ARM64],
		["x64", "f directly", ["f"], X64],
		["x64", "f after another family", ["g", "f"], X64],
	] as const)("%s emits %s without asking again", (consumer, __, order, target) => {
		let module!: AnalyzedModule;
		const reports = observed(() => {
			module = lower(SOURCE);
			for (const name of order) emit(module, name, target);
		});
		const ir = module.family("f");
		expect(Math.max(...sharedComputations(reports, ir))).toBe(1);
		expect(usesOf(reports, ir, "optimize")).toEqual({ asked: true, computations: 1 });
		expect(usesOf(reports, ir, consumer)).toEqual({ asked: true, computations: 0 });
	});

	test.each([
		["arm64", "[x]", ARM64],
		["arm64", "(x - 0) + 1", ARM64],
		["x64", "[x]", X64],
		["x64", "(x - 0) + 1", X64],
	] as const)(
		"%s emits %s from the operand uses that the first pass computed",
		(consumer, result, target) => {
			let module!: AnalyzedModule;
			const reports = observed(() => {
				module = lower(
					`export function f(x) { return ${result} } export function g(x) { return Math.hypot(x) }`,
				);
				for (const name of ["g", "f"]) emit(module, name, target);
			});
			// Every revision of `f` counts, also one that a pass replaced.
			const revisions = reports.filter(({ ir }) => ir.name === "f");
			expect(computations(revisions, "uses")).toBe(1);
			expect(usesOf(reports, module.family("f"), consumer).asked).toBe(true);
		},
	);

	describe("arm64 encodes a function again when a branch in it can't reach", () => {
		/** Makes the way around it longer than the 1 MiB that a conditional branch reaches. */
		const FAR = "g.a; ".repeat(12_000);

		test.each([
			["one version", `export function f(g, c) { if (c) { ${FAR} } return c }`, []],
			[
				"versions for int32 values, doubles and any result",
				`export function f(g, c, x) { let n = 0; while (g()) { n = n + 1; c = c + Math.sqrt(x) } if (c) { ${FAR} } return n }`,
				["types", "speculativeTypes"],
			],
		] as const)("from the one plan of %s", (_, source, assumptions) => {
			const machO = arm64Target.arm64MachO;
			const attempts: Array<boolean> = [];
			let alwaysFar = false;
			const target = vi.spyOn(arm64Target, "arm64MachO").mockImplementation((...args) => {
				const original = machO(...args);
				return {
					...original,
					machine(far) {
						attempts.push(far);
						return original.machine(alwaysFar || far);
					},
				};
			});
			try {
				let object = "";
				const reports = observed(() => {
					object = emit(lower(source, true), "f", ARM64);
				});
				expect(attempts).toEqual([false, true]);
				const analyses = reports.filter(({ consumer }) => consumer === "arm64");
				expect(analyses.map(({ ended }) => ended)).toEqual(["finished"]);
				const { questions } = analyses[0]!;
				for (const question of ["int32", "ranges"] as const)
					expect(questions[question].computations, question).toBe(1);
				for (const question of assumptions)
					expect(questions[question].requests, question).toBe(1);
				attempts.length = 0;
				alwaysFar = true;
				expect(emit(lower(source, true), "f", ARM64)).toBe(object);
				expect(attempts).toEqual([false]);
			} finally {
				target.mockRestore();
			}
		});

		test("and gives it the guards that the first attempt had", () => {
			/** Emits a method with more private reads than guards, with `revisits` to choose them. */
			const guarded = (between: string, revisits: number) => {
				const module = lower(
					`export class Box { #p = 1; read(g, c) { if (c) { ${between} } ${"g(this.#p); ".repeat(8)} } }`,
				);
				const summary = module.outline.families.find(({ name }) =>
					name.includes("read"),
				)!;
				const limited: AnalyzedModule = {
					...module,
					revisits: () => revisits,
					growth: () => ({ operations: 4, bytes: 4 * GUARDED_READ_BYTES }),
				};
				const inputs = familyInputs(module.outline, summary, false)!.inputs;
				return sha256(emitFamily(limited, summary.name, inputs, ARM64).object);
			};
			const plenty = 1_000;
			const all = guarded("", plenty);
			let enough = 0;
			while (guarded("", enough) !== all) enough++;
			expect(enough).toBeGreaterThan(0);
			const allFar = guarded(FAR, plenty);
			expect(guarded(FAR, enough)).toBe(allFar);
			expect(guarded(FAR, enough - 1)).not.toBe(allFar);
		});
	});

	test("what one family left does not change another family's object", () => {
		const alone = emit(lower(SOURCE), "g", ARM64);
		const module = lower(SOURCE);
		emit(module, "f", ARM64);
		expect(emit(module, "g", ARM64)).toBe(alone);
	});

	test("both decisions about the copies in a module body share its loops", () => {
		const source =
			"const one = (x) => x + 1; let sum = one(globalThis.start); for (let at = 0; at < 9; at++) sum = one(sum); export { sum }";
		let module!: AnalyzedModule;
		const reports = observed(() => {
			module = lower(source);
			emit(module, "<module>", ARM64);
		});
		const readers = reports.filter(
			({ ir, questions }) =>
				ir === module.family("<module>") && questions.loops.requests > 0,
		);
		expect(readers.length).toBeGreaterThan(1);
		expect(computations(readers, "loops")).toBe(1);
	});

	test("a backend asks again about SSA that a suspension rewrote", () => {
		let module!: AnalyzedModule;
		const reports = observed(() => {
			module = lower("export async function f(g, x) { await g(x); return x }");
			emit(module, "f", ARM64);
		});
		const emitted = reports.at(-1)!;
		expect(emitted.ir).not.toBe(module.family("f"));
		expect(emitted.questions.uses.computations).toBe(1);
	});

	describe("types that an earlier consumer left cost a later one what solving them does", () => {
		const ir = () =>
			family(
				"function f(go) { let a = 0, b = 0, c = 0, n = 1; while (go()) { n = n * 2.5; a = b; b = c; c = go() ? 1 : 'late' } return [a, b, c, n] }",
			);
		/** What a consumer with a quota sees and has left, after one without looked at `of`. */
		const ask = (of: FamilyIr, quota: number, then: (first: FamilyAnalysis) => void) => {
			const first = FamilyAnalysis.begin(of, "calls");
			expect(first.types.length).toBe(of.length);
			then(first);
			const revisits = new OptionalRevisits(quota);
			const second = FamilyAnalysis.begin(of, "optimize", revisits);
			const types = [...second.types];
			second.finish();
			return { types, left: revisits.left };
		};
		const keep = (first: FamilyAnalysis) => first.handOver();
		const drop = (first: FamilyAnalysis) => first.finish();
		const plenty = 1000;
		const cost = plenty - ask(ir(), plenty, drop).left;

		test("which is more than nothing here", () => expect(cost).toBeGreaterThan(1));

		test.each([
			["nothing", 0],
			["one operation too few", cost - 1],
			["just enough", cost],
			["plenty", plenty],
		])("with %s to spend", (_, quota) => {
			expect(ask(ir(), quota, keep)).toEqual(ask(ir(), quota, drop));
		});

		test("and are still there for the next when this one couldn't pay for them", () => {
			const of = ir();
			const reports = observed(() => {
				const first = FamilyAnalysis.begin(of, "calls");
				const narrow = [...first.types];
				first.handOver();
				const poor = FamilyAnalysis.begin(of, "optimize", new OptionalRevisits(0));
				expect([...poor.types]).not.toEqual(narrow);
				poor.handOver();
				const last = FamilyAnalysis.begin(of, "arm64");
				expect([...last.types]).toEqual(narrow);
				last.finish();
			});
			expect(reports.at(-1)!.questions.types.computations).toBe(0);
		});
	});

	test("answers that waited together come back as they were", () => {
		const ir = unanswered(
			family("function f(n) { let a = 0; while (a < n) a = a + 1; return [a, n] }"),
		);
		const reports = observed(() => {
			const first = FamilyAnalysis.begin(ir, "optimize");
			void [first.uses, first.phis, first.types];
			first.handOver();
			const second = FamilyAnalysis.begin(ir, "arm64");
			expect(columnUses(second)).toEqual(walkedUses(ir));
			expect(columnPhis(second)).toEqual(walkedPhis(ir));
			expect([...second.types]).toEqual([...solvedTypes(ir)]);
			second.finish();
		});
		const { uses, phis, types } = reports[1]!.questions;
		expect([uses, phis, types].map((counts) => counts.computations)).toEqual([0, 0, 0]);
	});

	const LARGE = `function f(g) { ${"g(1); ".repeat(4_000)} }`;

	function askForUses(ir: FamilyIr): Array<Array<number>> {
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		const uses = columnUses(analysis);
		analysis.handOver();
		return uses;
	}

	/** Has the worker keep so much for other families that it drops what it kept before. */
	function fillWorker(large = family(LARGE)): void {
		for (let other = 0; other < 200; other++) askForUses(unanswered(large));
	}

	test("a worker that keeps too many drops them and computes them again", () => {
		const ir = family(LARGE);
		const reports = observed(() => {
			askForUses(ir);
			fillWorker(ir);
			expect(askForUses(ir)).toEqual(walkedUses(ir));
		});
		expect(reports.at(-1)!.rebuilt).toEqual({ question: "uses", because: "evicted" });
		expect(Math.max(...reports.map(({ liveBytes }) => liveBytes))).toBeLessThan(
			16 * 1024 * 1024,
		);
	});

	describe("the buffers of what waits stay within the worker's budget", () => {
		const BUDGET = 8 * 1024 * 1024;
		const small = family("function f(c, x, y) { return c ? x : y }");

		/** Hands over until the worker drops what earlier tests left, whose keys may be gone. */
		function emptyWorker(): void {
			const large = family(LARGE);
			for (let before = 0; ;) {
				const [report] = observed(() => askForUses(unanswered(large)));
				if (report!.liveBytes < before) return;
				before = report!.liveBytes;
			}
		}

		function leavePredecessors(ir: FamilyIr): void {
			const analysis = FamilyAnalysis.begin(ir, "optimize");
			void analysis.predecessors;
			analysis.handOver();
		}

		/** The columns that `leavePredecessors` left for each of `irs` and that still wait. */
		function waitingColumns(irs: ReadonlyArray<FamilyIr>): Array<Int32Array> {
			const columns: Array<Int32Array> = [];
			const reports = observed(() => {
				for (const ir of irs) {
					const analysis = FamilyAnalysis.begin(ir, "arm64");
					columns.push(analysis.predecessors.predecessorStart);
					analysis.finish();
				}
			});
			return columns.filter(
				(_, at) => reports[at]!.questions.predecessors.computations === 0,
			);
		}

		const medium = family(`function f(g) { ${"g(1); ".repeat(1_000)} }`);
		const large = family(`function f(g) { ${"g(1); ".repeat(3_000)} }`);
		test.each<[string, () => FamilyIr]>([
			[
				"small answers wait between larger ones that were taken",
				() => {
					const ir = unanswered(small);
					const others = Array.from({ length: 5 }, () => unanswered(medium));
					for (const other of others) askForUses(other);
					leavePredecessors(ir);
					for (const other of others) FamilyAnalysis.begin(other, "arm64").finish();
					return ir;
				},
			],
			[
				"linking a call left a small part of larger answers",
				() => {
					const ir = unanswered(large);
					const analysis = FamilyAnalysis.begin(ir, "optimize");
					void analysis.uses;
					void analysis.predecessors;
					analysis.handOver();
					const linked = replaced(ir, Op.Number, Op.Not, 0);
					FamilyAnalysis.revise(ir, linked, "operands");
					return linked;
				},
			],
		])("when %s", (_, leave) => {
			emptyWorker();
			const columns = waitingColumns(Array.from({ length: 200 }, leave));
			expect(columns).not.toEqual([]);
			const buffers = new Set(columns.map(({ buffer }) => buffer));
			let bytes = 0;
			for (const { byteLength } of buffers) bytes += byteLength;
			expect(bytes).toBeLessThanOrEqual(BUDGET);
		});

		test("and charge a shared buffer once when its columns are handed over again", () => {
			emptyWorker();
			const ir = lengthened(family("function f(x) { return x }"), 252);
			let bytes = 0;
			const reports = observed(() => {
				const first = FamilyAnalysis.begin(ir, "optimize");
				void first.uses;
				void first.blockOf;
				first.handOver();

				const second = FamilyAnalysis.begin(ir, "calls");
				const { userStart, users } = second.uses;
				const { blockOf } = second;
				const columns = [userStart, users, blockOf];
				const buffers = new Set(columns.map(({ buffer }) => buffer));
				expect(buffers.size).toBeLessThan(columns.length);
				bytes = [...buffers].reduce((total, { byteLength }) => total + byteLength, 0);
				second.handOver();

				FamilyAnalysis.begin(small, "calls").finish();
				FamilyAnalysis.begin(ir, "arm64").finish();
				FamilyAnalysis.begin(small, "calls").finish();
			});
			const [, , waiting, , idle] = reports;
			expect(waiting!.liveBytes - idle!.liveBytes).toBe(bytes);
		});

		test("and hold the small answers of many families", () => {
			emptyWorker();
			const irs = Array.from({ length: 2_000 }, () => unanswered(small));
			irs.forEach(leavePredecessors);
			expect(waitingColumns(irs)).toHaveLength(irs.length);
		});

		test("so an answer above it is not copied, and what waits stays", () => {
			const huge = lengthened(family("function f(x) { return x }"), 1_200_000);
			const askForMuch = () => {
				const analysis = FamilyAnalysis.begin(huge, "optimize");
				const { uses, blockOf } = analysis;
				const bytes = uses.userStart.byteLength + blockOf.byteLength;
				analysis.handOver();
				return bytes;
			};
			emptyWorker();
			const ir = unanswered(small);
			leavePredecessors(ir);
			// The buffer that every analysis computes in grows to what the first one needed.
			expect(askForMuch()).toBeGreaterThan(BUDGET);
			const before = process.memoryUsage().arrayBuffers;
			askForMuch();
			expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(BUDGET / 2);
			expect(waitingColumns([ir])).toHaveLength(1);
		});
	});

	describe("the machine code is the same when the worker dropped them", () => {
		const object = (source: string, target: TargetOptions, meanwhile: () => void) => {
			const module = lower(source);
			const program = solveProgram(
				"main.js",
				new Map([["main.js", module.outline]]),
				() => undefined,
			);
			const summary = module.outline.families.find((entry) => entry.name === "f")!;
			const inputs = familyInputs(
				module.outline,
				summary,
				false,
				programScope(program),
			)!.inputs;
			meanwhile();
			return sha256(emitFamily(module, "f", inputs, target).object);
		};

		describe.each([
			["arm64", ARM64],
			["x64", X64],
		] as const)("on %s", (_target, target) => {
			test.each([
				[
					"of a loop whose types take what copies of its callees leave",
					"function twice(v) { return v * 2 } function number(v) { return v - 0 } export function f() { let sum = 0; for (let at = 0; at < 200; at++) sum += number(at) + twice(at); return sum }",
				],
				[
					"of a call that no longer reads the function it calls",
					"const f = function f(depth) { return f(depth + 1) + 1 }; export { f }",
				],
			])("%s", (_, source) => {
				expect(object(source, target, fillWorker)).toBe(object(source, target, () => {}));
			});
		});
	});
});

test.each([
	["constants", "function f(g) { g(1, 'one', true, null, undefined, -0, NaN) }"],
	["a branch", "function f(c, x, y) { return c ? x : y }"],
	[
		"a loop",
		"function f(n, g) { let sum = 0; for (let i = 0; i < n; i = i + 1) sum = sum + g(i); return sum }",
	],
	[
		"a handler",
		"function f(g, x) { let y = x; try { y = g(x) } catch (e) { return [e, y] } return y }",
	],
	["a suspension", "async function f(g, x) { await g(x); return x }"],
])("optimizing %s that nothing can improve returns the same function", (_, source) => {
	const ir = family(source);
	expect(optimize(ir)).toBe(ir);
});

describe("answers belong to one revision and one assumption", () => {
	test("a Math result is a Number only under the speculation, whichever is asked first", () => {
		const ir = lower("function f(x) { return Math.sqrt(x) }", true).family("f");
		const call = ir.op.indexOf(Op.MathCall);
		const speculativeFirst = FamilyAnalysis.begin(ir, "optimize");
		expect(speculativeFirst.speculativeTypes[call]).toBe(Type.number);
		expect(speculativeFirst.types[call]).not.toBe(Type.number);
		speculativeFirst.finish();
		const genericFirst = FamilyAnalysis.begin(ir, "optimize");
		expect(genericFirst.types[call]).not.toBe(Type.number);
		expect(genericFirst.speculativeTypes[call]).toBe(Type.number);
		genericFirst.finish();
	});

	test("a rewritten operand gets its own answers at an equal operation count", () => {
		const before = family("function f(x, y) { return x + x }");
		const sum = before.op.indexOf(Op.Add);
		const after = replaced(before, Op.Param, Op.Boolean, 1);
		const analysis = FamilyAnalysis.begin(before, "optimize");
		expect(analysis.types[sum]).not.toBe(Type.number);
		const next = analysis.replace(after, "values");
		expect(next.types[sum]).toBe(Type.number);
		next.finish();
	});

	test("an operand change at an unchanged opcode recomputes the operand-use index", () => {
		const before = unanswered(family("function f(x, y) { return [x + x, y] }"));
		const sum = before.op.indexOf(Op.Add);
		const y = before.op.findIndex((op, at) => op === Op.Param && before.a[at] === 1);
		const after = { ...before, b: before.b.with(sum, y) };
		const reports = observed(() => {
			const first = FamilyAnalysis.begin(before, "optimize");
			expect(columnUses(first)[y]).not.toContain(sum);
			const next = first.replace(after, "operands");
			expect(columnUses(next)[y]).toContain(sum);
			next.finish();
		});
		expect(reports.map(({ questions }) => questions.uses.computations)).toEqual([1, 1]);
	});

	test("a pass that returns its input keeps the analysis", () => {
		const ir = family("function f(x) { return x + 1 }");
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		const { uses } = analysis;
		expect(analysis.replace(ir, "control flow").uses).toBe(uses);
		analysis.finish();
	});

	test.each(["positions", "values", "operands", "transfers", "control flow"] as const)(
		"a %s rewrite agrees with a fresh computation",
		(reason) => {
			const source = family(
				"function f(c, x, y) { const choice = c ? x : y; return [choice + 1, x, y]; }",
			);
			const ir = unanswered(source);
			const param = ir.op.indexOf(Op.Param);
			const add = ir.op.indexOf(Op.Add);
			const oldNumber = ir.op.indexOf(Op.Number);
			const jump = ir.op.findIndex((op, at) => op === Op.Jump && ir.c[at]! > 0);
			const snapshot = (analysis: FamilyAnalysis) => ({
				uses: columnUses(analysis),
				phis: columnPhis(analysis),
				dominators: analysis.dominators.start.slice(),
				predecessors: analysis.predecessors.predecessors.slice(),
				types: analysis.types.slice(),
			});
			let revision!: FamilyIr;
			const reports = observed(() => {
				const first = FamilyAnalysis.begin(ir, "optimize");
				snapshot(first);
				if (reason === "positions") {
					revision = rebasePositions(ir, (offset) => offset + 17);
					expect(revision.entry).toBe(ir.entry + 17);
					expect(revision.position[add]).toBe(ir.position[add]! + 17);
				} else if (reason === "values") {
					revision = {
						...ir,
						op: ir.op.with(oldNumber, Op.String),
						a: ir.a.with(oldNumber, ir.names.length),
						names: [...ir.names, "seven"],
					};
				} else if (reason === "operands") {
					revision = { ...ir, a: ir.a.with(add, param) };
				} else if (reason === "transfers") {
					revision = { ...ir, operands: ir.operands.with(ir.b[jump]!, param) };
				} else {
					const graph = toGraph(ir);
					const branch = graph.op.indexOf(Op.Branch);
					[graph.b[branch], graph.c[branch]] = [graph.c[branch]!, graph.b[branch]!];
					revision = compact(graph);
				}
				const after =
					reason === "positions"
						? FamilyAnalysis.begin(revision, "optimize")
						: first.replace(revision, reason);
				const reused = snapshot(after);
				after.finish();
				const forced = FamilyAnalysis.begin(unanswered(revision), "optimize");
				expect(reused).toEqual(snapshot(forced));
				forced.finish();
			});
			const { questions, counters } = reports.find(({ ir }) => ir === revision)!;
			expect(questions.types.computations).toBe(reason === "positions" ? 0 : 1);
			expect(questions.dominators.computations).toBe(reason === "control flow" ? 1 : 0);
			expect(questions.phis.computations).toBe(
				reason === "transfers" || reason === "control flow" ? 1 : 0,
			);
			expect(questions.uses.computations).toBe(
				reason === "positions" || reason === "values" ? 0 : 1,
			);
			if (reason !== "positions")
				expect(counters.invalidations[reason]).toBeGreaterThan(0);
		},
	);

	test("position rebasing keeps the positions of bodies from elsewhere and missing locations", () => {
		const ir = family("function f(x) { return x + 1; }");
		const positioned = {
			...ir,
			position: ir.position
				.with(0, PLACED_POSITIONS + 5)
				.with(1, COPIED_POSITIONS + 3)
				.with(2, NO_SOURCE),
		};
		const rebased = rebasePositions(positioned, (offset) => offset + 2);
		expect(Array.from(rebased.position.subarray(0, 3))).toEqual([
			PLACED_POSITIONS + 5,
			COPIED_POSITIONS + 3,
			NO_SOURCE,
		]);
		expect(canonicalBytes(rebased)).toEqual(canonicalBytes(ir));
	});

	test("an acyclic family with no phis does not build a phi index", () => {
		const ir = unanswered(family("function f(c, x, y) { if (c) return x; return y; }"));
		const [report] = observed(() => {
			const analysis = FamilyAnalysis.begin(ir, "optimize");
			expect(columnPhis(analysis)).toEqual(walkedPhis(ir));
			expect(analysis.takers.takers).toHaveLength(0);
			analysis.finish();
		});
		expect(report!.questions.phis.computations).toBe(0);
		expect(report!.counters.scansSkipped[FamilyFlag.phis]).toBeGreaterThan(0);
	});

	test("the first consumer can reuse the verifier's dominator tree", () => {
		const ir = unanswered(family("function f(c, x, y) { return c ? x : y; }"));
		const [report] = observed(() => {
			FamilyAnalysis.verify(ir);
			const analysis = FamilyAnalysis.begin(ir, "optimize");
			expect(analysis.dominators.reachable).toBe(ir.blocks);
			analysis.finish();
		});
		expect(report!.questions.dominators.computations).toBe(0);
	});
});

describe("answers that follow from the operands and edges alone", () => {
	const SHAPES = {
		"a repeated operand": "function f(x) { return x + x }",
		"an unused definition": "function f(x, y) { x(); return y }",
		"a list that repeats a value": "function f(g, x) { return g(x, x, [x, x]) }",
		"a loop":
			"function f(n) { let a = 0; let b = 1; for (let i = 0; i < n; i = i + 1) { const t = a; a = b; b = t + b } return a }",
		"a handler":
			"function f(g, x) { let y = x; try { y = g(x); g(y) } catch (e) { return [e, y, y] } return y }",
		"a suspension":
			"async function f(g, x) { for (const y of x) { await g(y, x) } return x }",
	};
	const expectWalked = (ir: FamilyIr) => {
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		expect(columnUses(analysis)).toEqual(walkedUses(ir));
		expect(columnPhis(analysis)).toEqual(walkedPhis(ir));
		analysis.finish();
	};

	test.each(Object.entries(SHAPES))(
		"%s matches a walk over the operands",
		(_, source) => {
			expectWalked(family(source));
		},
	);

	/** The blocks of `start` and those that a way leads to from there. */
	const reachedFrom = (ir: FamilyIr, start: Iterable<number>) => {
		const reached = new Set(start);
		for (const block of reached)
			for (const next of successors(ir, block)) reached.add(next);
		return reached;
	};

	test.each(Object.entries(SHAPES))(
		"%s has every block that can reach itself among those that repeat",
		(_, source) => {
			const ir = family(source);
			const analysis = FamilyAnalysis.begin(ir, "optimize");
			const repeats = [...analysis.repeats.subarray(0, ir.blocks)];
			analysis.finish();
			const again = [...repeats.keys()].filter((block) =>
				reachedFrom(ir, successors(ir, block)).has(block),
			);
			expect(again.filter((block) => repeats[block] === 0)).toEqual([]);
			expect(repeats.includes(1)).toBe(again.length > 0);
		},
	);

	test.each(Object.entries(SHAPES))(
		"%s has values live from what makes them to what reads them",
		(_, source) => {
			const ir = family(source);
			const analysis = FamilyAnalysis.begin(ir, "optimize");
			const { blockOf, liveness } = analysis;
			const liveInto = [...ir.op.keys()].map((value) => {
				const found: Array<number> = [];
				forEachLiveIn(ir, liveness, value, blockOf[value]!, (block) => found.push(block));
				return found;
			});
			const isOdd = Uint8Array.from(ir.op, (_op, value) => value % 2);
			const marked = [...markedLiveIn(ir, liveness, blockOf, isOdd)];
			const blocks = [...blockOf];
			analysis.finish();

			const before = Array.from({ length: ir.blocks }, (): Array<number> => []);
			for (const from of before.keys())
				for (const to of successors(ir, from)) before[to]!.push(from);
			const uses = walkedUses(ir);
			const walked = uses.map((users, value) => {
				// Code generation makes a constant where something reads it.
				if (isConstant(ir.op[value]!)) return [];
				const into = new Set<number>();
				const goBack = (block: number) => {
					if (block === blocks[value] || into.has(block)) return;
					into.add(block);
					before[block]!.forEach(goBack);
				};
				for (const user of users) goBack(blocks[user]!);
				return [...into].toSorted((one, other) => one - other);
			});
			expect(liveInto).toEqual(walked);
			expect(marked).toEqual(
				marked.map((_mark, block) =>
					walked.some(
						(into, value) =>
							value % 2 === 1 &&
							(into.includes(block) ||
								// The jumps into its block carry the value of a phi there.
								(ir.op[value] === Op.Phi &&
									blocks[value] === block &&
									uses[value]!.length > 0)),
					)
						? 1
						: 0,
				),
			);
		},
	);

	test("a repeated operand counts once per read", () => {
		const ir = family(SHAPES["a repeated operand"]);
		const sum = ir.op.indexOf(Op.Add);
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		expect(columnUses(analysis)[ir.a[sum]!]).toEqual([sum, sum]);
		analysis.finish();
	});

	test("an edge that never runs stays in the columns and out of the result", () => {
		const foldedWithout = (source: string) => {
			const never = replaced(family(source), Op.Param, Op.Boolean, 0);
			expectWalked(never);
			return optimize(never);
		};
		const forwarded = foldedWithout("function f(c, x, y) { return (c ? x : y) + 1 }");
		expect(opNames(forwarded)).not.toContain("Phi");
		const sum = forwarded.a[forwarded.op.indexOf(Op.Return)]!;
		expect(forwarded.op[sum]).toBe(Op.Add);
		expect(
			[forwarded.a[sum]!, forwarded.b[sum]!].some(
				(operand) => forwarded.op[operand] === Op.Param && forwarded.a[operand] === 2,
			),
		).toBe(true);
		const folded = foldedWithout("function f(c, x) { return (c ? x : 1) + 1 }");
		const value = folded.a[folded.op.indexOf(Op.Return)]!;
		expect(folded.op[value]).toBe(Op.Number);
		expect(folded.constants[folded.a[value]!]).toBe(2);
	});
});

describe("phis of a family that another one reads", () => {
	/** `f` and `g` reach the nested functions through phis of `make`. */
	const JOINED = `export function make(c, a, b) {
	const up = (l, r) => l - r, down = (l, r) => r - l;
	const f = c ? up : down, g = a ? b : c ? down : up;
	return [(list) => list.sort(f), (x) => f(x, 1) + g(1, x) + 1, (x) => g(x, 2) - 1];
}
export class Pair {
	constructor(x) { this.box = x ? new Pair(0) : new Map() }
	get() { return this.box.get() }
}`;
	const parent = family(JOINED, "make");
	const child = family("function f(n) { let a = 0; while (a < n) a = a + 1; return a }");
	/** Its phi index takes a quarter of what a worker keeps. */
	const huge = lengthened(parent, 500_000);
	const evictionPhi = huge.op.indexOf(Op.Phi);

	/** Reports what `work` computes, and has the worker drop every answer that waits by then. */
	function evicting(work: () => void): Array<AnalysisReport> {
		const reports: Array<AnalysisReport> = [];
		let isEvicting = false;
		observeAnalyses((report) => {
			if (isEvicting) return;
			reports.push(report);
			isEvicting = true;
			// Without an analysis of its own, since the reader's may be live.
			for (let other = 0; other < 5; other++)
				FamilyAnalysis.visitPhi(unanswered(huge), "calls", evictionPhi, () => true);
			isEvicting = false;
		});
		try {
			work();
		} finally {
			observeAnalyses(undefined);
		}
		return reports;
	}

	function visitedPhis(ir: FamilyIr): Array<Array<[value: number, jump: number]>> {
		return Array.from({ length: ir.length }, (_, phi) => {
			const inputs: Array<[number, number]> = [];
			FamilyAnalysis.visitPhi(ir, "calls", phi, (value, jump, edge) => {
				expect(edge).toBe(inputs.length);
				return inputs.push([value, jump]) > 0;
			});
			return inputs;
		});
	}

	function phisComputedOf(ir: FamilyIr, reports: ReadonlyArray<AnalysisReport>): number {
		return computations(
			reports.filter((report) => report.ir === ir),
			"phis",
		);
	}

	test("are computed once while they are kept, and leave the reader's analysis usable", () => {
		const ir = unanswered(parent);
		const reports = observed(() => {
			for (const reader of [unanswered(child), unanswered(child)]) {
				const analysis = FamilyAnalysis.begin(reader, "calls");
				const { uses } = analysis;
				expect(visitedPhis(ir)).toEqual(walkedPhis(ir));
				expect(visitedPhis(reader)).toEqual(walkedPhis(reader));
				expect(analysis.uses).toBe(uses);
				expect(columnUses(analysis)).toEqual(walkedUses(reader));
				expect([...analysis.types]).toEqual([...solvedTypes(reader)]);
				analysis.finish();
			}
			const next = FamilyAnalysis.begin(ir, "arm64");
			expect(columnPhis(next)).toEqual(walkedPhis(ir));
			next.finish();
		});
		expect(phisComputedOf(ir, reports)).toBe(1);
	});

	test("join the answers that wait for that family already", () => {
		const ir = unanswered(parent);
		const reports = observed(() => {
			const first = FamilyAnalysis.begin(ir, "calls");
			expect(columnUses(first)).toEqual(walkedUses(ir));
			first.handOver();
			visitedPhis(ir);
			const next = FamilyAnalysis.begin(ir, "arm64");
			expect(columnUses(next)).toEqual(walkedUses(ir));
			next.finish();
		});
		expect(computations(reports, "uses")).toBe(1);
	});

	test("are visited until the reader has seen enough", () => {
		let seen = 0;
		FamilyAnalysis.visitPhi(parent, "calls", parent.op.indexOf(Op.Phi), () => {
			seen++;
			return false;
		});
		expect(seen).toBe(1);
	});

	/** Describes the calls of `JOINED` with `quota` revisits for each of its families. */
	const describeWith = (quota: number) => {
		const module = lower(JOINED);
		const families = new Map(
			module.outline.families
				.filter(({ name, owner }) => (owner ?? name) === "make")
				.map(({ name, owner }) => [
					name,
					{
						ir: unanswered(module.family(name)),
						owner,
						revisits: new OptionalRevisits(quota),
					},
				]),
		);
		return {
			ir: families.get("make")!.ir,
			run: () => ({
				described: describeCalls(families),
				left: [...families.values()].map(({ revisits }) => revisits.left),
			}),
		};
	};

	test("serve all its nested functions from one computation", () => {
		const { ir, run } = describeWith(1_000);
		expect(phisComputedOf(ir, observed(run))).toBe(1);
	});

	test("cost a search the same whether they waited, were dropped or were never asked for", () => {
		const found = new Set<string>();
		for (let quota = 0; quota <= 40; quota += 4) {
			const asked = describeWith(quota);
			visitedPhis(asked.ir);
			const waited = asked.run();
			expect(describeWith(quota).run(), `with ${quota}`).toEqual(waited);
			const { ir, run } = describeWith(quota);
			let dropped: typeof waited | undefined;
			const reports = evicting(() => (dropped = run()));
			expect(phisComputedOf(ir, reports)).toBeGreaterThan(1);
			expect(dropped, `with ${quota}`).toEqual(waited);
			found.add(JSON.stringify([...waited.described]));
		}
		expect(found.size).toBeGreaterThan(1);
	});

	test.each<[string, TargetOptions]>([
		["arm64", ARM64],
		["x64", { arch: "x86-64" }],
	])("give the same %s code when the worker dropped them", (_, target) => {
		const compiled = () => {
			const module = lower(JOINED);
			return module.outline.families.map((summary) => [
				summary.name,
				module.revisits(summary.name),
				sha256(
					emitFamily(
						module,
						summary.name,
						familyInputs(module.outline, summary, false)!.inputs,
						target,
					).object,
				),
			]);
		};
		const kept = compiled();
		let dropped: typeof kept | undefined;
		evicting(() => (dropped = compiled()));
		expect(dropped).toEqual(kept);
	});
});

describe("an ended analysis", () => {
	const kept = family("function f(x, y) { return [x - y, x] }");
	const swapped: FamilyIr = {
		...kept,
		a: Int32Array.from(kept.a, (a, index) =>
			kept.op[index] === Op.Sub ? kept.b[index]! : a,
		),
	};
	const retyped = replaced(swapped, Op.Param, Op.String, 0);

	test("a cancelled family leaves nothing for an equally long one on the same scratch", () => {
		const cancelled = FamilyAnalysis.begin(kept, "optimize");
		const stale = {
			uses: cancelled.uses.users,
			types: cancelled.types,
			blocks: cancelled.blockOf,
		};
		expect(retyped.length).toBe(kept.length);

		const next = FamilyAnalysis.begin(retyped, "optimize");
		expect(columnUses(next)).toEqual(walkedUses(retyped));
		expect([...next.types]).toEqual([...solvedTypes(retyped)]);
		expect(stale.uses.buffer).toBe(next.uses.users.buffer);
		for (const ask of [
			() => cancelled.uses,
			() => cancelled.phis,
			() => cancelled.types,
			() => cancelled.speculativeTypes,
			() => cancelled.blockOf,
			() => cancelled.predecessors,
			() => cancelled.scratch,
			() => cancelled.finish(),
		])
			expect(ask).toThrow("analysis of f was used after it ended");
		next.finish();
	});

	test("a cancelled consumer can't take or pay for the types that were left for it", () => {
		const loop = family(
			"function f(go) { let x = 0; while (go()) x = 'late'; return x }",
		);
		const optimizer = FamilyAnalysis.begin(loop, "optimize");
		expect([...optimizer.types]).toEqual([...solvedTypes(loop)]);
		optimizer.handOver();
		const revisits = new OptionalRevisits(100);
		const cancelled = FamilyAnalysis.begin(loop, "calls", revisits);
		FamilyAnalysis.begin(kept, "optimize").finish();
		expect(() => cancelled.types).toThrow("analysis of f was used after it ended");
		expect(revisits.left).toBe(100);
	});

	test.each(["finish", "handOver"] as const)(
		"%s zeroes the views it handed out",
		(end) => {
			const analysis = FamilyAnalysis.begin(kept, "optimize");
			const { types } = analysis;
			expect(types.some((type) => type !== 0)).toBe(true);
			analysis[end]();
			expect(types.every((type) => type === 0)).toBe(true);
			expect(() => analysis.types).toThrow("analysis of f was used after it ended");
			const next = FamilyAnalysis.begin(kept, "arm64");
			expect([...next.types]).toEqual([...solvedTypes(kept)]);
			next.finish();
		},
	);

	test("a family whose emission threw does not change the next one's object", () => {
		const module = lower(`export function f(a, b) { return a[b] === "*" ? a : b - 1 }`);
		const before = sha256(emit(module, "f"));
		const refused = lower(UNSUPPORTED);
		const reports = observed(() => {
			expect(() => emit(refused, "wide")).toThrow("unsupported capture vector");
			expect(sha256(emit(module, "f"))).toBe(before);
		});
		expect(reports.map(({ ended }) => ended)).toEqual(["cancelled", "finished"]);
	});
});

describe("diagnostics", () => {
	test("a report counts one revision and names what ended it", () => {
		const ir = unanswered(family("function f(x) { return +x }"));
		const other = unanswered(family("function g(x) { return [x] }", "g"));
		const reports = observed(() => {
			const cancelled = FamilyAnalysis.begin(ir, "optimize");
			void cancelled.types;
			void cancelled.types;
			const next = FamilyAnalysis.begin(other, "optimize");
			void next.uses;
			next.finish();
		});
		expect(reports.map(({ ir: { name }, ended }) => [name, ended])).toEqual([
			["f", "cancelled"],
			["g", "finished"],
		]);
		const { types } = reports[0]!.questions;
		expect(types).toMatchObject({ requests: 2, computations: 1 });
		expect(types.visits).toBeGreaterThanOrEqual(ir.length);
		expect(types.bytes).toBeGreaterThanOrEqual(ir.length);
		expect(reports[1]!.questions.types.requests).toBe(0);
		expect(reports[1]!.questions.uses.computations).toBe(1);
		expect(reports[1]!.rebuilt).toBeUndefined();
	});

	test("an observer never sees a family whose emission threw under another observer", () => {
		const source =
			"export function f(a, b) { return a[b] } export function g(x) { return [x] }";
		const module = lower(source);
		const refused = lower(UNSUPPORTED);
		const earlier: Array<AnalysisReport> = [];
		observeAnalyses((report) => earlier.push(report));
		expect(() => emit(refused, "wide")).toThrow("unsupported capture vector");
		const reports = observed(() => {
			emit(module, "g");
			emit(module, "f");
		});
		expect(earlier).toEqual([]);
		expect(reports.map(({ ir, ended, rebuilt }) => [ir, ended, rebuilt])).toEqual([
			[module.family("g"), "finished", undefined],
			[module.family("f"), "finished", undefined],
		]);
	});

	test("live bytes include the copies that wait and those a consumer took over", () => {
		// A copy, for which nothing waits yet.
		const ir = { ...family("function f(x) { return x + x }") };
		const reports = observed(() => {
			const first = FamilyAnalysis.begin(ir, "optimize");
			void first.uses;
			first.handOver();
			const second = FamilyAnalysis.begin(ir, "arm64");
			void second.uses;
			second.finish();
			const third = FamilyAnalysis.begin(ir, "arm64");
			third.finish();
		});
		const { bytes } = reports[0]!.questions.uses;
		// Earlier families of this worker may still wait, so count from what the last one saw.
		const [waits, taken, idle] = reports.map(({ liveBytes }) => liveBytes);
		expect(taken! - idle!).toBe(bytes);
		expect(waits! - idle!).toBeGreaterThanOrEqual(2 * bytes);
	});

	test("a rebuild names the first question asked again and what had ended its answer", () => {
		const ir = unanswered(family("function f(x) { return x + x }"));
		const reports = observed(() => {
			const cancelled = FamilyAnalysis.begin(ir, "optimize");
			void cancelled.uses;
			const retry = FamilyAnalysis.begin(ir, "optimize");
			void retry.types;
			void retry.uses;
			const rewritten = retry.replace(replaced(ir, Op.Param, Op.Boolean, 1), "values");
			void rewritten.types;
			rewritten.finish();
		});
		expect(reports.map(({ rebuilt }) => rebuilt)).toEqual([
			undefined,
			{ question: "uses", because: "cancelled" },
			{ question: "types", because: "replaced" },
		]);
	});
});

/**
 * The solver and an operand walk as the oracle for every revision of real code. The
 * second round begins after every other family used the buffer.
 */
test.each([
	"node_modules/fresh/index.js",
	"node_modules/send/index.js",
	"tests/fixtures/express-5/app.js",
	"node_modules/marked/lib/marked.esm.js",
])("every family of %s gets the answers of a fresh computation", (file) => {
	const module = analyzeModule(
		file,
		"dependency",
		readFileSync(path.join(repositoryRoot, file), "utf8"),
		{ digest: sha256 },
	);
	const irs = module.outline.families.flatMap(({ name }) => {
		const ir = module.family(name);
		const resumable = lowerSuspensions(ir);
		return resumable === ir ? [ir] : [ir, resumable];
	});
	expect(irs.length).toBeGreaterThan(0);
	const expectFresh = (analysis: FamilyAnalysis) => {
		const { ir } = analysis;
		const revisits = OptionalRevisits.of(ir);
		const int32 = analysis.int32(revisits);
		const ranges = analysis.ranges(revisits);
		const solved = solvedRanges(ir, int32);
		const agree =
			JSON.stringify(columnUses(analysis)) === JSON.stringify(walkedUses(ir)) &&
			JSON.stringify(columnPhis(analysis)) === JSON.stringify(walkedPhis(ir)) &&
			Buffer.compare(analysis.speculativeTypes, solvedTypes(ir, true)) === 0 &&
			Buffer.compare(analysis.types, solvedTypes(ir)) === 0 &&
			Buffer.compare(int32, solvedInt32(ir)) === 0 &&
			Buffer.compare(ranges.hazards, solved.hazards) === 0 &&
			Buffer.compare(ranges.nonNegative, solved.nonNegative) === 0 &&
			Buffer.compare(ranges.wide, solved.wide) === 0;
		expect(agree, ir.name).toBe(true);
	};
	for (const [at, ir] of irs.entries()) {
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		expectFresh(analysis);
		// Every other family leaves its analysis unfinished, as a throw does.
		if (at % 2 === 0) analysis.handOver();
	}
	for (const ir of irs) {
		const analysis = FamilyAnalysis.begin(ir, "arm64");
		expectFresh(analysis);
		analysis.finish();
	}
});

test("optimizing after a cancelled optimization gives the canonical SSA of a clean one", () => {
	const ir = family('function f(a, i, n) { i++; return a[i] === "*" ? `${n}` : +n }');
	const clean = canonicalBytes(optimize(ir));
	const broken = {
		...ir,
		names: new Proxy([], {
			get: () => {
				throw new Error("stop");
			},
		}),
	};
	expect(() => optimize(broken)).toThrow("stop");
	expect(canonicalBytes(optimize(ir))).toEqual(clean);
});

describe("a module analyzed again from its earlier summaries gets those of a clean analysis", () => {
	const settles =
		"async function f() {} f(); function g() { let n = 0; return () => n++ }";
	const publishes = (assignment: string) => `function a() { return 1 }
function b() { return 2 }
function swap() { ${assignment} }
swap();
export { a as default };
`;
	test.each([
		["its first declaration moves off the start of the file", settles, `\n${settles}`],
		["its first statement moves off the start of the file", "await 0", "\nawait 0"],
		["a moved declaration reaches the start of the file", `\n${settles}`, settles],
		[
			"the export that a built-in module publishes becomes a variable",
			publishes("b = a"),
			publishes("a = b"),
			"node:test",
		],
	])("when %s", (_, before, after, sourceBuiltin?: string) => {
		const analyze = (source: string, previous?: AnalyzedModule["outline"]["families"]) =>
			analyzeModule("main.js", "dependency", source, {
				digest: sha256,
				...(sourceBuiltin === undefined ? {} : { sourceBuiltin }),
				...(previous === undefined ? {} : { previous }),
			}).outline.families;
		expect(analyze(after, analyze(before))).toEqual(analyze(after));
	});
});
