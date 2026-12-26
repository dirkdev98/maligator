import { describe, expect, test } from "vitest";
import {
	FamilyAnalysis,
	observeAnalyses,
	OptionalRevisits,
} from "../../src/compiler/analysis.ts";
import { describeCalls } from "../../src/compiler/calls.ts";
import type { DeclaredFamily } from "../../src/compiler/calls.ts";
import {
	familyInputs,
	programScope,
	resolveExport,
	solveProgram,
} from "../../src/compiler/facts.ts";
import { isLiteral } from "../../src/compiler/fields.ts";
import { familySymbol, resolveSpecifier } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { makeObjectsLate } from "../../src/compiler/late-objects.ts";
import { propagateConstants } from "../../src/compiler/optimize.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { analyzeModule } from "../../src/compiler/source.ts";
import { describeFlow } from "../../src/compiler/value-flow.ts";
import { countPaths } from "./paths.ts";
import { analyzeProgram, sha256, watched } from "./program.ts";

/**
 * Owner: J. A pass may look at an operation several times, but not once for every other
 * operand, input, argument or name next to it. The budget of optional work counts visits,
 * so it can't stop one visit that grows with the function.
 */

const many = (count: number, text: (at: number) => string, by = " ") =>
	Array.from({ length: count }, (_, at) => text(at)).join(by);

/** Walks an array inside the engine, where a watched column would see nothing of a copy. */
const WALKS = [
	Symbol.iterator,
	"filter",
	"find",
	"flatMap",
	"forEach",
	"includes",
	"indexOf",
	"map",
	"reduce",
	"slice",
	"some",
] as const;

type Sized = { readonly length?: number };

/** What `run` reads of the lists it watches, walks of any array, and adds to any set. */
function countLooks(
	run: (watch: <Column extends object>(column: Column) => Column) => void,
) {
	let looks = 0;
	const lists: object = Array.prototype;
	const sets: object = Set.prototype;
	const replaced = [
		...WALKS.map((name) => ({
			holder: lists,
			name,
			looksOf: (list: Sized) => list.length!,
		})),
		{ holder: sets, name: "add", looksOf: () => 1 },
	].map(({ holder, name, looksOf }) => {
		const property = Object.getOwnPropertyDescriptor(holder, name)!;
		return { holder, name, looksOf, property };
	});
	// Replaced by hand: a spy walks its own arguments, which would call it again.
	for (const { holder, name, looksOf, property } of replaced) {
		const original = property.value as (...given: Array<unknown>) => unknown;
		Object.defineProperty(holder, name, {
			...property,
			value: function (this: Sized, ...given: Array<unknown>) {
				looks += looksOf(this);
				return Reflect.apply(original, this, given);
			},
		});
	}
	try {
		run((column) => watched(column, () => looks++));
	} finally {
		for (const { holder, name, property } of replaced)
			Object.defineProperty(holder, name, property);
	}
	return looks;
}

function watchedIr(
	ir: FamilyIr,
	watch: <Column extends object>(column: Column) => Column,
): FamilyIr {
	return { ...ir, op: watch(ir.op), a: watch(ir.a), operands: watch(ir.operands) };
}

/** The functions of a module, as they were lowered. */
function loweredAll(source: string): ReadonlyArray<FamilyIr> {
	const revisions: Array<FamilyIr> = [];
	observeAnalyses(({ ir }) => revisions.push(ir));
	try {
		analyzeProgram(new Map([["main.js", source]]), "main.js");
	} finally {
		observeAnalyses(undefined);
	}
	return [...new Map(revisions.reverse().map((ir) => [ir.name, ir])).values()];
}

const lowered = (source: string) =>
	loweredAll(source).find(({ name }) => name === "use")!;

const ample = () => new OptionalRevisits(1_000_000);
const sizeOf = (ir: FamilyIr) => ir.length + ir.operands.length;

type Source = (count: number) => string;

/** Four times as much of everything may take about as many looks per operation or name. */
function expectProportional(looksPer: (count: number) => number): void {
	expect(looksPer(160)).toBeLessThan(1.25 * looksPer(40));
}

describe("propagating constants looks at each input of a phi a few times", () => {
	test.each<readonly [name: string, source: Source]>([
		[
			"a switch whose arms assign one constant",
			(count) =>
				`export function use(k) { let s; switch (k) { ${many(count, (at) => `case ${at}: s = 1; break;`)} default: s = 1 } return s }`,
		],
		[
			"a loop that carries many variables",
			(count) =>
				`export function use(g) { ${many(count, (at) => `let v${at} = 0;`)} while (g()) { ${many(count, (at) => `v${at} = v${(at + 1) % count} + 1;`)} } return [${many(count, (at) => `v${at},`)}] }`,
		],
		[
			"a handler that sees many variables after each of many calls",
			(count) =>
				`export function use(g) { ${many(count, (at) => `let v${at} = 0;`)} try { ${many(count, (at) => `v${at} = g();`)} } catch {} return [${many(count, (at) => `v${at},`)}] }`,
		],
	])("%s", (_, source) => {
		expectProportional((count) => {
			const ir = lowered(source(count));
			const looks = countLooks((watch) => {
				const analysis = FamilyAnalysis.begin(watchedIr(ir, watch), "optimize");
				const { phis } = analysis;
				const seen = new Proxy(analysis, {
					get: (target, key): unknown =>
						key === "phis"
							? { ...phis, phiValues: watch(phis.phiValues) }
							: Reflect.get(target, key, target),
				});
				propagateConstants(seen, { revisits: ample() });
				analysis.finish();
			});
			return looks / sizeOf(ir);
		});
	});
});

describe("making objects late looks at each operand a few times", () => {
	test.each<readonly [name: string, source: Source]>([
		[
			"one record for every argument of a call",
			(count) =>
				`export function use(f, x) { const p = { x }; if (f) f(${many(count, () => "p,")}); return p.x }`,
		],
		[
			"another record for each argument of a call",
			(count) =>
				`export function use(f, x) { ${many(count, (at) => `const p${at} = { x: x + ${at} };`)} if (f) f(${many(count, (at) => `p${at},`)}); return [${many(count, (at) => `p${at}.x,`)}] }`,
		],
		[
			"another array for each argument of a call",
			(count) =>
				`export function use(f, x) { ${many(count, (at) => `const p${at} = [x + ${at}];`)} if (f) f(${many(count, (at) => `p${at},`)}); return [${many(count, (at) => `p${at}[0],`)}] }`,
		],
	])("%s", (_, source) => {
		expectProportional((count) => {
			const ir = lowered(source(count));
			const growth = { operations: 1_000_000, bytes: 1_000_000 };
			let late = ir;
			const looks = countLooks((watch) => {
				late = makeObjectsLate(watchedIr(ir, watch), { revisits: ample(), growth });
			});
			const paths = countPaths(late, {
				calls: (at) => late.op[at] === Op.CallValue,
				literals: (at) => isLiteral(late.op[at]!),
			});
			const quiet = paths.filter(({ calls }) => calls === 0);
			const calling = paths.filter(({ calls }) => calls > 0);
			expect(quiet).not.toEqual([]);
			expect(calling).not.toEqual([]);
			expect(Math.min(...calling.map(({ literals }) => literals))).toBeGreaterThan(
				Math.max(...quiet.map(({ literals }) => literals)),
			);
			return looks / sizeOf(ir);
		});
	});
});

describe("describing the calls of a function looks at each value a few times", () => {
	const read = "function read(p) { return p.x }\nfunction first(p) { return p[0] }\n";
	test.each<readonly [name: string, source: Source]>([
		[
			"two records that the arms of a switch pick from",
			(count) =>
				`${read}export function use(k) { const a = { x: 1 }, b = { x: 2 }; let p; switch (k) { ${many(count, (at) => `case ${at}: p = ${at % 2 ? "a" : "b"}; break;`)} default: p = a } return read(p) }`,
		],
		[
			"two records with many writes that many joins pick from",
			(count) =>
				`${read}export function use(k) { const a = { x: 1 }, b = { x: 2 }; ${many(count, (at) => `a.x = k + ${at};`)} return [${many(count, (at) => `read(k === ${at} ? a : b),`)}] }`,
		],
		[
			"two arrays with many writes that many joins pick from",
			(count) =>
				`${read}export function use(k) { const a = [1], b = [2]; ${many(count, (at) => `a[0] = k + ${at};`)} return [${many(count, (at) => `first(k === ${at} ? a : b),`)}] }`,
		],
		[
			"a result with many fields that are all converted",
			(count) =>
				`function make(k) { return { ${many(count, (at) => `x${at}: k,`)} } }\nexport function use(k) { const p = make(k); return [${many(count, (at) => `p.x${at} + 1,`)}] }`,
		],
	])("%s", (_, source) => {
		expectProportional((count) => {
			const ir = lowered(source(count));
			const looks = countLooks((watch) =>
				describeCalls(
					new Map([
						["use", { ir: watchedIr(ir, watch), owner: null, revisits: ample() }],
					]),
				),
			);
			return looks / sizeOf(ir);
		});
	});
});

describe("following values to where they are used looks at each use a few times", () => {
	test.each<readonly [name: string, source: Source]>([
		[
			"a function that is every argument of a call",
			(count) =>
				`export function use(g) { const own = () => g; return [g(${many(count, () => "own,")}), g.m(${many(count, () => "own,")})] }`,
		],
		[
			"another function for each argument of a call",
			(count) =>
				`export function use(g) { ${many(count, (at) => `const own${at} = () => g;`)} return g(${many(count, (at) => `own${at},`)}) }`,
		],

		[
			"results that every later call of a handler passes on",
			(count) =>
				`export function use(g) { ${many(count, (at) => `let v${at} = 0;`)} try { ${many(count, (at) => `v${at} = g(${at});`)} } catch {} return [${many(count, (at) => `v${at},`)}] }`,
		],
	])("%s", (_, source) => {
		expectProportional((count) => {
			const irs = loweredAll(source(count)).filter(({ kind }) => kind !== "module");
			const looks = countLooks((watch) =>
				describeFlow(
					new Map<string, DeclaredFamily>(
						irs.map((ir) => [
							ir.name,
							{
								ir: watchedIr(ir, watch),
								owner: ir.name === "use" ? null : "use",
								revisits: ample(),
							},
						]),
					),
					() => [1, 1],
					false,
				),
			);
			return looks / irs.reduce((sum, ir) => sum + sizeOf(ir), 0);
		});
	});
});

describe("names that a module imports are looked up without going through the others", () => {
	const exportedFunctions = (count: number) =>
		many(count, (at) => `export function e${at}(a) { return a + ${at} }`);

	/** A module that calls everything another one exports. */
	function imported(count: number) {
		const names = many(count, (at) => `e${at},`);
		const files = new Map([
			[
				"main.js",
				`import { ${names} } from "./dep.js";\nexport function use(a) { return [${many(count, (at) => `e${at}(a),`)}] }`,
			],
			["dep.js", exportedFunctions(count)],
		]);
		const modules = analyzeProgram(files, "main.js");
		const outlines = new Map([...modules].map(([id, { outline }]) => [id, outline]));
		return { modules, program: solveProgram("main.js", outlines, resolveSpecifier) };
	}

	test("in what the other module exports", () => {
		expectProportional((count) => {
			const { outline } = analyzeModule(
				"dep.js",
				"dependency",
				exportedFunctions(count),
				{
					digest: sha256,
				},
			);
			const names = Array.from({ length: count }, (_, at) => `e${at}`);
			const resolved: Array<ReturnType<typeof resolveExport>> = [];
			const looks = countLooks((watch) => {
				const exported = watch(outline.exports);
				const scope = { exportsOf: () => exported, resolve: resolveSpecifier };
				for (const name of names) resolved.push(resolveExport(scope, "dep.js", name));
			});
			expect(
				resolved.map((binding) => (binding === "ambiguous" ? binding : binding?.name)),
			).toEqual(names.map((name) => familySymbol("dep.js", "dependency", name)));
			return looks / count;
		});
	});

	test("in the inputs of a function", () => {
		expectProportional((count) => {
			const { modules, program } = imported(count);
			const main = modules.get("main.js")!;
			const summary = main.outline.families.find(({ name }) => name === "use")!;
			const { inputs } = familyInputs(
				main.outline,
				summary,
				false,
				programScope(program),
			)!;
			expect(inputs.calls).toHaveLength(count);
			const looks = countLooks((watch) =>
				planFamily(main, "use", { ...inputs, calls: watch(inputs.calls) }),
			);
			return looks / count;
		});
	});
});
