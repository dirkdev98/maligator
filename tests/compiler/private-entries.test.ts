import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { EntryContradiction, privateEntries } from "../../src/compiler/entries.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { LimitsName } from "../../src/compiler/limits.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import { checkEntries } from "../../src/compiler/plan.ts";
import { emitPortableFamily } from "../../src/compiler/portable.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { parsed } from "./lowering-testing.ts";
import { analyzeProgram, mapTargets, planUse, repositoryRoot } from "./program.ts";

/**
 * Owner: G2, one call decision per function. A module offers entries for Numbers at a
 * price that its lowering fixed, takes back those that don't pay, and keeps the rest as
 * they are: what a call passes and gets is settled before any code is made.
 */

/** The functions of a module with an entry of their own, by name. */
function entries(
	source: string,
	options?: Pick<AnalyzeOptions, "limits" | "contradicted">,
): Array<string> {
	return analyzeProgram(new Map([["main.js", source]]), "main.js", options)
		.get("main.js")!
		.outline.families.flatMap(({ entry }) => (entry === undefined ? [] : [entry.family]))
		.toSorted();
}

describe("an entry has to pay for its code by the calls that use it", () => {
	const callers = (count: number, call: string) =>
		Array.from(
			{ length: count },
			(_, at) => `export const use${at} = (list, n) => ${call}`,
		).join("\n");

	test("in bytes, when its few operations are large ones", () => {
		const read = "function read(list, at) { return list[at * 2] }\n";
		expect(entries(read + callers(1, "read(list, +n)"))).toEqual([]);
		expect(entries(read + callers(2, "read(list, +n)"))).toEqual(["read"]);
	});

	test("in bytes, also through a method and under other names", () => {
		const read = `class Items { item(from, index) { const place = index * 2; return from[place] } }
const items = new Items()
`;
		expect(entries(read + callers(1, "items.item(list, +n)"))).toEqual([]);
		expect(entries(read + callers(2, "items.item(list, +n)"))).toHaveLength(1);
	});

	test("which as many small operations do for one call", () => {
		const pick = "function pick(list, at) { return at * 2 > 9 ? list : null }\n";
		expect(entries(pick + callers(1, "pick(list, +n)"))).toEqual(["pick"]);
	});

	test("in operations, when it has many", () => {
		const steps = Array.from({ length: 12 }, (_, at) => `n = n * ${at + 2} - 1`);
		const run = `function run(n) { ${steps.join("; ")}; return n }\n`;
		expect(entries(run + callers(1, "run(+n)"))).toEqual([]);
		expect(entries(run + callers(4, "run(+n)"))).toEqual(["run"]);
	});
});

test("an entry has a symbol that no function has by its key", () => {
	const source = `const items = {
	pick: (from, index) => from[index * 2 + 1],
	"pick:numbers": () => 5,
};
export const first = (list, n) => items.pick(list, +n);
export const second = (list, n) => items.pick(list, +n);
export const other = () => items["pick:numbers"]();`;
	const { families } = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
		"main.js",
	)!.outline;
	const symbols = families.map(({ symbol }) => symbol);
	expect(families.filter(({ entry }) => entry !== undefined)).toHaveLength(1);
	expect(new Set(symbols).size).toBe(symbols.length);
});

describe("functions that call each other start with every entry", () => {
	// Without a literal, only what a function gets says that it computes with Numbers.
	const steps = (count: number) => "sum = sum * n - sum; ".repeat(count);
	/** Too large for one of its two callers, unless the other one's entry stays too. */
	const even = `function even(n, sum) { ${steps(4)}return n < 1 ? sum : odd(n - sum, sum - n) }`;
	const odd = (more = "") =>
		`function odd(n, sum) { ${more}return n < 1 ? -sum : even(n - sum, sum - n) }`;
	const use = "export const use = (n) => even(+n, 1)";

	test("and keep those that only pay together, in whatever order they are declared", () => {
		expect(entries([even, odd(), use].join("\n"))).toEqual(["even", "odd"]);
		expect(entries([use, odd(), even].join("\n"))).toEqual(["even", "odd"]);
	});

	test("and lose one that doesn't pay, with those that needed it", () => {
		expect(entries([even, odd(steps(9)), use].join("\n"))).toEqual([]);
		expect(entries([use, odd(steps(9)), even].join("\n"))).toEqual([]);
	});

	test("while an entry that pays without it stays, and calls what is left", () => {
		const start = `function start(n, sum) { return n > 9 ? sum : odd(n * 2, sum - n) }`;
		const source = [
			"export const use = (n) => start(+n, 1)",
			start,
			odd(steps(9)),
			even,
		].join("\n");
		expect(entries(source)).toEqual(["start"]);
		const { ir, symbolOf, planOf } = planUse({ "main.js": source }, { keepCalls: true });
		const linked = ir.callees.find((callee) => callee.kind === "symbol")!;
		expect(linked.symbol).toBe(symbolOf("start"));
		const { ir: inner } = planOf(linked.entry!.symbol);
		expect(inner.signature!.parameters).toEqual([Type.number, Type.number]);
		expect(
			inner.callees.filter((callee) => callee.kind === "symbol" && callee.entry),
		).toEqual([]);
	});

	test("and settle for one whose own call once decided whether its entry was small enough", () => {
		const fixture = path.join(
			repositoryRoot,
			"tests/local/recursive-fast-entry-cycle.mjs",
		);
		const source = readFileSync(fixture, "utf8");
		const { functions } = parsed(source);
		expect(functions).toHaveLength(2);
		const [{ start: firstStart, end: firstEnd }, { start: secondStart, end: secondEnd }] =
			[functions[0]!, functions[1]!];
		const reordered =
			source.slice(0, firstStart) +
			source.slice(secondStart, secondEnd) +
			source.slice(firstEnd, secondStart) +
			source.slice(firstStart, firstEnd) +
			source.slice(secondEnd);
		for (const order of [source, reordered]) expect(entries(order)).toEqual(["nearest"]);
	});

	test.each([
		["stands", 0],
		["falls with its last function", 60],
	])("in work that follows the number of calls when a chain of them %s", (_, last) => {
		const reads = (functions: number) => {
			// Each needs the calls of both its neighbours to pay.
			const chain = Array.from({ length: functions }, (_, at) => {
				const next = at === functions - 1 ? "sum" : `f${at + 1}(n - sum, sum - n)`;
				const more = steps(at === functions - 1 ? last : 3);
				return `function f${at}(n, sum) { ${more}return n < 1 ? ${next} : f${Math.max(at - 1, 0)}(n - sum, sum - n) }`;
			});
			const { families } = analyzeProgram(
				new Map([
					["main.js", `${chain.join("\n")}\nexport const use = (n) => f0(+n, 1)`],
				]),
				"main.js",
			).get("main.js")!.outline;
			let count = 0;
			const own = families.filter(({ entry }) => entry === undefined);
			const watched = own.map((family) => ({
				...family,
				...(family.calls === undefined
					? {}
					: {
							calls: {
								...family.calls,
								requests: family.calls.requests?.map((request) => ({
									...request,
									get numbers() {
										count++;
										return request.numbers;
									},
								})),
							},
						}),
			}));
			const callees = new Map(own.map(({ name }) => [name, name]));
			const chosen = privateEntries(
				watched,
				{
					calleeOf: ({ callee }) => callees.get(callee[0]!.slice(1)),
					calleesOf: ({ callee }) => [callees.get(callee[0]!.slice(1))!],
				},
				LIMITS.standard,
			);
			expect(chosen).toHaveLength(last === 0 ? functions : 1);
			return count;
		};
		const small = reads(20);
		expect(small).toBeGreaterThan(0);
		expect(reads(80)).toBeLessThan(5 * small);
	});
});

test("a call in a loop makes an entry for fields pay sooner", () => {
	const place = `function place(n) { ${"n = n * 3 - 1; ".repeat(45)}return { at: n } }\n`;
	const once = "export const use = (list) => place(list.length).at";
	const repeated =
		"export const use = (n) => { while (n < 9) n = place(n).at; return n }";
	expect(entries(place + once)).toEqual([]);
	expect(entries(place + repeated)).toEqual(["place"]);
});

describe("every limit follows the profile of the build", () => {
	const many = Array.from({ length: 100 }, (_, at) => at);
	/** How much of something a module gets under a profile, which its limit decides. */
	const gets: ReadonlyArray<
		readonly [name: string, amount: (limits: LimitsName) => number]
	> = [
		[
			"the operations an entry for Numbers may have",
			(limits) =>
				many.filter(
					(size) =>
						entries(
							`function run(n) { ${"n = n * 3 - 1; ".repeat(size)}return n }
export const use = (n) => run(+n)`,
							{ limits },
						).length > 0,
				).length,
		],
		[
			"the operations an entry for fields may have",
			(limits) =>
				many.filter(
					(size) =>
						entries(
							`function place(n) { ${"n = n * 3 - 1; ".repeat(size)}return { at: n } }
export const use = (list) => place(list.length).at`,
							{ limits },
						).length > 0,
				).length,
		],
		[
			"the operations an entry that gets fields may have",
			(limits) =>
				many.filter(
					(size) =>
						entries(
							`function scaled(p) { let n = p.at; ${"n = n * 3 - 1; ".repeat(size)}return n }
export const use = (list) => scaled({ at: list })`,
							{ limits },
						).length > 0,
				).length,
		],
		[
			"the looks for callbacks",
			(limits) =>
				entries(
					`const orders = { ${many.map((at) => `by${at}(left, right) { return left - right * ${at} }`).join(", ")} }
export const use = (list) => [${many.map((at) => `list.sort(orders.by${at})`).join(", ")}]`,
					{ limits },
				).length,
		],
		[
			"the operations a copied body may have",
			(limits) =>
				many.filter((size) => {
					const reads = Array.from({ length: size }, (_, at) => `of.f${at}`);
					const { ir } = planUse(
						{
							"main.js": `function read(of) { return [${reads.join(", ")}] }
export const use = (list) => { while (list.next) read(list) }`,
						},
						{ limits },
					);
					return !ir.op.includes(Op.Call);
				}).length,
		],
		[
			"the growth by copied bodies",
			(limits) => {
				const { ir } = planUse(
					{
						"main.js": `function part(a, b) { return [a, b, a - b, b - a] }
export const use = (list) => [${many.map((at) => `part(list, ${at})`).join(", ")}]`,
					},
					{ limits },
				);
				return many.length - [...ir.op].filter((op) => op === Op.Call).length;
			},
		],
	];
	test.each(gets)("%s", (_, amount) => {
		const standard = amount("standard");
		expect(standard).toBeGreaterThan(0);
		const wide = amount("wide");
		expect(wide).toBeGreaterThan(1.5 * standard);
		expect(wide).toBeLessThan(2.5 * standard);
	});
});

describe("an entry that the code of a body contradicts", () => {
	const source = `function outer(n) { return n < 1 ? 0 : inner(n - 1) }
function inner(n) { return n * 2 > 9 ? outer(n - 3) : 1 }
function other(n) { return n * 3 - 1 }
export const use = (n) => [outer(+n), inner(+n), other(+n)]`;
	const symbolIn = (name: string) =>
		analyzeProgram(new Map([["main.js", source]]), "main.js")
			.get("main.js")!
			.outline.families.find(({ entry }) => entry?.family === name)!.symbol;

	test("goes with those that call it or that it calls, and no other", () => {
		expect(entries(source)).toEqual(["inner", "other", "outer"]);
		for (const name of ["inner", "outer"])
			expect(entries(source, { contradicted: [symbolIn(name)] })).toEqual(["other"]);
		expect(entries(source, { contradicted: [symbolIn("other")] })).toEqual([
			"inner",
			"outer",
		]);
	});

	test("leaves the calls of its function to the public entry", () => {
		const { ir } = planUse(
			{ "main.js": source },
			{ keepCalls: true, contradicted: [symbolIn("inner")] },
		);
		const called = ir.callees.flatMap((callee) =>
			callee.kind === "symbol" && callee.entry !== undefined ? [callee.entry.symbol] : [],
		);
		expect(called).toEqual([symbolIn("other")]);
	});

	const contradiction = (check: () => void) => {
		try {
			check();
		} catch (error) {
			if (error instanceof EntryContradiction) return error.symbol;
			throw error;
		}
		return undefined;
	};

	test("is found by what it returns", () => {
		const plan = planUse({ "main.js": source }).planOf(symbolIn("other"));
		expect(contradiction(() => checkEntries(plan))).toBeUndefined();
		const promises = { ...plan, returns: [Type.string] };
		expect(contradiction(() => checkEntries(promises))).toBe(symbolIn("other"));
	});

	test("is found by what a call passes", () => {
		const plan = planUse({ "main.js": source }, { keepCalls: true });
		expect(contradiction(() => checkEntries(plan))).toBeUndefined();
		const callees = plan.ir.callees.map((callee) =>
			callee.kind === "symbol" && callee.entry?.symbol === symbolIn("inner")
				? {
						...callee,
						entry: {
							...callee.entry,
							signature: { ...callee.entry.signature, parameters: [Type.string] },
						},
					}
				: callee,
		);
		expect(
			contradiction(() => checkEntries({ ...plan, ir: { ...plan.ir, callees } })),
		).toBe(symbolIn("inner"));
	});

	test("is found for a portable image as well", () => {
		const module = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
			"main.js",
		)!;
		const { outline } = module;
		const program = solveProgram(
			"main.js",
			new Map([["main.js", outline]]),
			() => undefined,
		);
		const use = outline.families.find(
			({ name }) => module.family(name).functionName === "use",
		)!;
		const { inputs } = familyInputs(outline, use, true, programScope(program))!;
		const changed = mapTargets(inputs, (target) =>
			target.entry?.symbol === symbolIn("inner")
				? {
						...target,
						entry: {
							...target.entry,
							signature: { ...target.entry.signature!, parameters: [Type.string] },
						},
					}
				: target,
		);
		const emit = (given: typeof inputs) => () =>
			void emitPortableFamily(module, use.name, given);
		expect(contradiction(emit(inputs))).toBeUndefined();
		expect(contradiction(emit(changed))).toBe(symbolIn("inner"));
	});
});
