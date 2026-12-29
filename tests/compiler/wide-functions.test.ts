import { describe, expect, test } from "vitest";
import {
	FamilyAnalysis,
	observeAnalyses,
	OptionalRevisits,
} from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { describeCalls } from "../../src/compiler/calls.ts";
import type { CallRequest, DeclaredFamily } from "../../src/compiler/calls.ts";
import { privateEntries } from "../../src/compiler/entries.ts";
import { resolveExport } from "../../src/compiler/exports.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { isLiteral } from "../../src/compiler/fields.ts";
import { familySymbol, resolveSpecifier } from "../../src/compiler/graph.ts";
import { familyIr, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { makeObjectsLate } from "../../src/compiler/late-objects.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import { propagateConstants } from "../../src/compiler/optimize.ts";
import { placeBodies } from "../../src/compiler/placements.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { calleesWithin } from "../../src/compiler/program-index.ts";
import { SOURCE_PATH_LENGTH } from "../../src/compiler/value-answers.ts";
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

/** What `run` reads of the lists it watches, walks of any array, and adds to any set or map. */
function countLooks(
	run: (watch: <Column extends object>(column: Column) => Column) => void,
) {
	let looks = 0;
	const lists: object = Array.prototype;
	const sets: object = Set.prototype;
	const maps: object = Map.prototype;
	const replaced = [
		...WALKS.map((name) => ({
			holder: lists,
			name,
			// A slice only reads what it gives.
			looksOf: (list: Sized, result: unknown) =>
				(name === "slice" ? (result as Sized) : list).length!,
		})),
		{ holder: sets, name: "add", looksOf: () => 1 },
		{ holder: maps, name: "set", looksOf: () => 1 },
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
				const result: unknown = Reflect.apply(original, this, given);
				looks += looksOf(this, result);
				return result;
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
	return familyIr(
		ir,
		{ ...ir, op: watch(ir.op), a: watch(ir.a), operands: watch(ir.operands) },
		ir,
	);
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
const AMPLE = { operations: 1_000_000, bytes: 1_000_000 };
const sizeOf = (ir: FamilyIr) => ir.length + ir.operands.length;

type Source = (count: number) => string;

/**
 * Several times as much of everything may take about as many looks per operation or name.
 * Work that grows with every path through the input needs small `sizes`, or the larger
 * one never ends.
 */
function expectProportional(
	looksPer: (count: number) => number,
	[small, large]: readonly [number, number] = [40, 160],
): void {
	expect(looksPer(large)).toBeLessThan(1.25 * looksPer(small));
}

describe("lowering looks for the value of a variable in a few blocks", () => {
	const names = (count: number) => many(count, (at) => `v${at}`, ", ");
	const starts = (count: number) => many(count, (at) => `let v${at} = g(${at});`);
	test.each<readonly [name: string, source: Source]>([
		[
			"after branches that leave it alone",
			(count) =>
				`export function use(g) { ${starts(count)} ${many(count, (at) => `if (g(${at})) g();`)} return [${names(count)}] }`,
		],
		[
			"after protected blocks that leave it alone",
			(count) =>
				`export function use(g) { ${starts(count)} ${many(count, () => `try { g() } catch { g() } finally { g() }`)} return [${names(count)}] }`,
		],
		[
			"between the defaults of other parameters",
			(count) =>
				`export function use(${many(count, (at) => `v${at} = ${at}`, ", ")}) { return [${names(count)}] }`,
		],
		[
			"after loops that leave it alone",
			(count) =>
				`export function use(g) { ${starts(count)} ${many(count, () => `while (g()) if (g()) break;`)} return [${names(count)}] }`,
		],
	])("%s", (_, source) => {
		expectProportional((count) => {
			const text = source(count);
			return countLooks(() => void lowered(text)) / count;
		});
	});
});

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
					get: (target, key): unknown => {
						if (key === "phis") return { ...phis, phiValues: watch(phis.phiValues) };
						// A method of the analysis reads private state, which a proxy has none of.
						const member: unknown = Reflect.get(target, key, target);
						return typeof member === "function" ? member.bind(target) : member;
					},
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
			let late = ir;
			const looks = countLooks((watch) => {
				late = makeObjectsLate(watchedIr(ir, watch), {
					revisits: ample(),
					growth: AMPLE,
				});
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

test("running callbacks in their caller looks at each value a few times", () => {
	expectProportional((count) => {
		const irs = loweredAll(
			`export function use(list, g) { ${many(count, (at) => `const v${at} = g(${at}); list.forEach((item) => { g(item, v${at}) });`)} }`,
		);
		const ir = irs.find(({ name }) => name === "use")!;
		const looks = countLooks((watch) => {
			const families = irs.map(
				(each) =>
					[
						each.name,
						{
							ir: each === ir ? watchedIr(ir, watch) : each,
							owner: each === ir ? null : "use",
							growth: AMPLE,
							waits: each === ir,
							revisits: ample(),
						},
					] as const,
			);
			const placed = placeBodies(new Map(families), LIMITS.standard);
			expect(placed.get("use")!.calls).toHaveLength(count);
		});
		return looks / sizeOf(ir);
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

test("a callee that many paths of bindings lead to is followed once through each binding", () => {
	// Each binding holds one of three of the level before, so the paths triple per level.
	const level = (at: number) =>
		`const s${at + 1} = () => { f${at + 1} = c ? f${at} : c > 1 ? g${at} : h${at}; g${at + 1} = c ? g${at} : c > 1 ? h${at} : f${at}; h${at + 1} = c ? h${at} : c > 1 ? f${at} : g${at}; };`;
	const source: Source = (count) =>
		`export function use(c) { let f0 = () => 0, g0 = () => 1, h0 = () => 2; ${many(count, (at) => `let f${at + 1}, g${at + 1}, h${at + 1};`)} ${many(count, level)} return [${many(count, (at) => `s${at + 1},`)} () => f${count}()] }`;
	expectProportional(
		(count) => {
			const irs = loweredAll(source(count)).filter(({ kind }) => kind !== "module");
			const looks = countLooks((watch) =>
				describeCalls(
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
				),
			);
			return looks / irs.reduce((sum, ir) => sum + sizeOf(ir), 0);
		},
		[6, 12],
	);
});

describe("the origins of a binding are found once for all that read it", () => {
	const describedCalls = (irs: ReadonlyArray<FamilyIr>) =>
		describeCalls(
			new Map<string, DeclaredFamily>(
				irs.map((ir) => [
					ir.name,
					{ ir, owner: ir.name === "use" ? null : "use", revisits: ample() },
				]),
			),
		);
	const familiesOf = (source: string) =>
		loweredAll(source).filter(({ kind }) => kind !== "module");

	test.each<readonly [name: string, source: Source, sizes: readonly [number, number]]>([
		[
			"when each function saves it, calls it and restores it",
			(count) =>
				`export function use(q) { let at = q(); return [${many(count, () => "() => { const saved = at; saved(); at = saved; saved.m(); },")}] }`,
			[40, 160],
		],
		[
			"when the functions pass values around a few bindings",
			(count) =>
				`export function use(q) { let a = q(), b = q(), c = q(); return [${many(count, (at) => `() => { ${["a = b; b = c", "b = a; c = b", "c = a; a = c"][at % 3]}; a(); b(); c(); },`)}] }`,
			[40, 160],
		],
		[
			"when each function takes a step from it and stores that",
			(count) =>
				`export function use(q) { let node = q(); return [${many(count, () => "() => { const from = node; from.go(); node = from.next; },")}] }`,
			[40, 160],
		],
		[
			"when one store leads to a long chain of others",
			(count) =>
				`export function use(q) { let at = q(); ${many(40, (at) => `let v${at} = q();`)} return [() => { at = v0 }, ${many(39, (at) => `() => { v${at} = v${at + 1} },`)} ${many(count, () => "() => { const saved = at; saved(); at = saved; },")}] }`,
			[80, 320],
		],
		[
			"when each of a chain of bindings gets the next one twice, up to a receiver",
			(count) =>
				`export function use(q) { ${many(count + 1, (at) => `let v${at} = q();`)} function Made() { v${count} = this; v0.go = function () { return this }; } return [Made, ${many(count, (at) => `() => { v${at} = v${at + 1} }, () => { v${at} = v${at + 1} },`)}] }`,
			[6, 18],
		],
	])("%s", (_, source, sizes) => {
		expectProportional((count) => {
			const irs = familiesOf(source(count));
			const looks = countLooks((watch) =>
				describedCalls(irs.map((ir) => watchedIr(ir, watch))),
			);
			return looks / irs.reduce((sum, ir) => sum + sizeOf(ir), 0);
		}, sizes);
	});

	const calleesOf = (functions: ReadonlyArray<string>) => {
		const irs = familiesOf(
			`export function use(q) { const f = () => 0, g = () => 1; const first = { f, g }; let one = first, two = f, three = g; return [${functions.join(", ")}] }`,
		);
		return [...describedCalls(irs).values()].flatMap(({ calls }) =>
			(calls.requests ?? []).map(({ callee }) => callee),
		);
	};

	test("a binding that is stored what it held has all of the others for each reader", () => {
		const functions = ["() => { two = three }", "() => { three = two }"];
		const callees = calleesOf([...functions, "() => { two() }", "() => { three() }"]);
		expect(callees).toHaveLength(2);
		expect(callees[0]).toHaveLength(2);
		expect(callees[1]).toEqual(callees[0]);
	});

	test("a binding that is stored a step from itself has that for each reader, whoever asks first", () => {
		const step = "() => { const from = one; from(); one = from.next }";
		const back = "() => { const held = two; held(); one = held }";
		const keep = "() => { two = one }";
		const read = "() => { one() }";
		const inOrder = calleesOf([step, read, back, keep]);
		expect(inOrder).toHaveLength(3);
		const [stepping, reading] = inOrder;
		expect(stepping).toContainEqual(expect.stringMatching(/\.next$/));
		expect(stepping).toEqual(reading);
		expect(new Set(calleesOf([keep, back, read, step]))).toEqual(new Set(inOrder));
	});

	describe("whichever function asks first", () => {
		/** The callees of the calls and the callbacks in each function, described in this order. */
		const calleesByName = (
			irs: ReadonlyArray<FamilyIr>,
			arrange = (callee: ReadonlyArray<string>) => callee,
		) => {
			const described = describeCalls(
				new Map<string, DeclaredFamily>(
					irs.map((ir) => {
						const end = ir.name.lastIndexOf("/");
						const owner = end < 0 ? null : ir.name.slice(0, end);
						return [ir.name, { ir, owner, revisits: ample() }];
					}),
				),
			);
			const calleeOf = ({ callee }: CallRequest) => arrange(callee);
			return Object.fromEntries(
				[...described].map(([name, { calls }]) => [
					name,
					{
						calls: (calls.requests ?? []).map(calleeOf),
						callbacks: (calls.callbacks ?? []).map(calleeOf),
					},
				]),
			);
		};
		const inBothOrders = (source: string) => {
			const [outer, ...inner] = familiesOf(source).toSorted(
				(one, other) => Number(other.name === "use") - Number(one.name === "use"),
			);
			return [
				calleesByName([outer!, ...inner]),
				calleesByName([outer!, ...inner.toReversed()]),
			] as const;
		};

		const chain = (count: number, readers: string) =>
			`export function use(q) { const f = () => 0; ${many(count, (at) => `let v${at} = q();`)} return [${readers}, ${many(count - 1, (at) => `() => { v${at} = v${at + 1} },`)} () => { v${count - 1} = f }] }`;

		test("a chain of a thousand bindings leads to its end", () => {
			const orders = inBothOrders(
				chain(1000, "function first() { v0() }, function middle() { v12() }"),
			);
			for (const { "use/first": first, "use/middle": middle } of orders) {
				expect(first?.calls).toEqual([["fuse/f"]]);
				expect(middle?.calls).toEqual([["fuse/f"]]);
			}
		});

		test("a callback has the origins that a call of the same binding has", () => {
			const orders = inBothOrders(
				chain(30, "function called() { v0() }, function passed() { q().sort(v0) }"),
			);
			for (const { "use/called": called, "use/passed": passed } of orders)
				expect(passed?.callbacks).toEqual(called?.calls ?? [[]]);
		});

		test("local values that a loop steps between have the same origins", () => {
			const [one, other] = inBothOrders(
				`export function use(q) { const out = []; let x = { a: q }, y = { b: q }; while (q()) { const cx = x, cy = y; out.push(function left() { cx() }, function right() { cy() }); x = cy.next; y = cx.prev } return out }`,
			);
			expect(one["use/left"]!.calls).toEqual([["ouse@0", "ouse@1\n.next"]]);
			expect(one["use/right"]!.calls).toEqual([["ouse@0\n.prev", "ouse@1"]]);
			expect(other).toEqual(one);
		});

		test("a local value that a loop moves two steps at once has the path of both", () => {
			const [one, other] = inBothOrders(
				`export function use(q) { const out = []; let x = { a: q }; while (q()) { const cx = x, next = x.next; out.push(function read() { cx() }, function ahead() { next() }); x = next.next } return out }`,
			);
			expect(one["use/read"]!.calls).toEqual([["ouse@0", "ouse@0\n.next\n.next"]]);
			expect(other).toEqual(one);
		});

		test("a binding has its origins in the order of its stores", () => {
			const [one, other] = inBothOrders(
				`export function use(q) { let at = q(); return [function save() { const held = q() ? at : { a: q }; held(); at = held; at = { b: q } }, function read() { at() }] }`,
			);
			expect(one["use/read"]!.calls).toEqual([["ouse/save@0", "ouse/save@1"]]);
			expect(other).toEqual(one);
		});

		test("a value that a cycle of stores passes on has its own steps", () => {
			const [one, other] = inBothOrders(
				`export function use(q) { let at = { a: q }; return [function read() { at() }, function move() { const next = at.next; next(); at = next }] }`,
			);
			expect(one["use/read"]!.calls).toEqual([["ouse@0", "ouse@0\n.next"]]);
			expect(one["use/move"]!.calls).toEqual([["ouse@0\n.next", "ouse@0\n.next\n.next"]]);
			expect(other).toEqual(one);
		});

		test("a binding with too many origins still is a part of its cycles", () => {
			// A search that begins at `wide` knows that it has too many before it gets to `end`,
			// and one that begins at `back` doesn't.
			const [one, other] = inBothOrders(
				`export function use(q) { let wide = q(), back = q(), end = q(), middle = q(), start = q(); return [function first() { wide() }, function last() { end() }, function save() { wide = back; wide = { c: q }; wide = { d: q }; wide = { e: q }; wide = end; back = wide; back = { a: q }; back = { b: q }; end = { f: q }; end = middle.up; middle = { g: q }; middle = start.up; start = { h: q }; start = wide.up }, function other() { back() }] }`,
			);
			expect(one["use/last"]!.calls).toHaveLength(1);
			expect(other).toEqual(one);
		});

		test("random programs have the same origins", () => {
			let state = 5;
			const below = (count: number) => {
				state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
				return (state >>> 8) % count;
			};
			const pick = (from: ReadonlyArray<string>) => from[below(from.length)]!;
			const shuffled = <Item>(items: ReadonlyArray<Item>) => {
				const left = [...items];
				return items.map(() => left.splice(below(left.length), 1)[0]!);
			};
			const cells = ["a", "b", "c", "d"];
			const locals = ["x", "y", "z"];
			const value = (names: ReadonlyArray<string>) => {
				const [one, other] = [pick(names), pick(names)];
				return pick([
					one,
					`${one}.next`,
					`${one}.next.prev`,
					`new ${one}()`,
					`(q() ? ${one} : ${other}.next)`,
				]);
			};
			const statement = () =>
				pick([
					`${pick(cells)} = ${value([...cells, ...locals])};`,
					`${pick([...cells, ...locals])}();`,
					`q().sort(${pick([...cells, ...locals])});`,
					`${pick(cells)}.go = function () { ${pick(cells)} = this; this.next() };`,
				]);
			const program = () => {
				const long = below(3) === 0 ? 30 : 0;
				const functions = [
					...Array.from(
						{ length: 5 },
						(_, at) => `function h${at}() { ${statement()} ${statement()} }`,
					),
					...Array.from(
						{ length: long },
						(_, at) =>
							`function s${at}() { w${at} = ${at + 1 < long ? `w${at + 1}` : pick(cells)} }`,
					),
					...(long > 0 ? [`function end() { ${pick(cells)} = w0; w0() }`] : []),
				];
				return `export function use(q) { const out = [], f = () => 0; ${cells.map((name) => `let ${name} = ${pick(["f", "q()", "{ f }"])};`).join(" ")} ${many(long, (at) => `let w${at} = q();`)} let i = { a: q }, j = { b: q }, k = f; while (q()) { const x = i, y = j, z = k; out.push(${functions.join(", ")}); i = ${value(locals)}; j = ${value(locals)}; k = ${value(locals)} } return out }`;
			};
			for (let run = 0; run < 60; run++) {
				const source = program();
				const irs = familiesOf(source);
				const outer = irs.filter(({ name }) => name === "use");
				const inner = irs.filter(({ name }) => name !== "use");
				// The order of the functions is that of their stores, which the origins follow.
				const sorted = (callee: ReadonlyArray<string>) => callee.toSorted();
				const first = calleesByName([...outer, ...inner], sorted);
				for (let order = 0; order < 4; order++)
					expect(calleesByName([...outer, ...shuffled(inner)], sorted), source).toEqual(
						first,
					);
			}
		});
	});

	test("the receiver of each method that is stored on a shared binding takes a few looks", () => {
		expectProportional((count) => {
			const irs = familiesOf(
				`export function use(q) { let at = q(); return [${many(count, (method) => `{ m${method}() { at = this; at.go${method} = function () { return this } } },`)}] }`,
			);
			const looks = countLooks((watch) =>
				describedCalls(irs.map((ir) => watchedIr(ir, watch))),
			);
			return looks / irs.reduce((sum, ir) => sum + sizeOf(ir), 0);
		});
	});
});

test("a key that many paths of sums lead to is followed once through each sum", () => {
	// Each name is one of three sums of the level before, so the paths grow sixfold per level.
	const level = (at: number) =>
		`const a${at + 1} = c ? a${at} + b${at} : c > 1 ? b${at} + d${at} : d${at} + a${at}; const b${at + 1} = c ? b${at} + d${at} : c > 1 ? d${at} + a${at} : a${at} + b${at}; const d${at + 1} = c ? d${at} + a${at} : c > 1 ? a${at} + b${at} : b${at} + d${at};`;
	const source: Source = (count) =>
		`export function use(c, o, a0, b0, d0) { ${many(count, level)} return o[a${count}]() }`;
	expectProportional(
		(count) => {
			const ir = lowered(source(count));
			const looks = countLooks((watch) =>
				describeFlow(
					new Map<string, DeclaredFamily>([
						["use", { ir: watchedIr(ir, watch), owner: null, revisits: ample() }],
					]),
					() => [1, 1],
					false,
				),
			);
			return looks / sizeOf(ir);
		},
		[3, 6],
	);
});

test("a key reads the same whether a longer sum of it was followed before it or after", () => {
	// An answer that the end of a search cut short is for readers with as little left, never
	// for one that may search further. Each name adds a letter to the one before.
	const near = Math.floor(SOURCE_PATH_LENGTH / 2);
	const far = SOURCE_PATH_LENGTH + near;
	const sums = many(far, (at) => `const s${at + 1} = s${at} + "x";`);
	const keysOf = (body: string) => {
		const ir = lowered(`export function use() { const s0 = "I"; ${sums} ${body} }`);
		const { flow } = describeFlow(
			new Map<string, DeclaredFamily>([["use", { ir, owner: null, revisits: ample() }]]),
			() => [1, 1],
			false,
		);
		return (flow?.global ?? []).map(([, key]) => key);
	};
	const [whole] = keysOf(`return globalThis[s${near}]`);
	const [cut] = keysOf(`return globalThis[s${far}]`);
	expect(cut).not.toEqual(whole);
	expect(
		keysOf(`const deep = globalThis[s${far}]; return [deep, globalThis[s${near}]]`),
	).toEqual([cut, whole]);
	expect(
		keysOf(`const first = globalThis[s${near}]; return [first, globalThis[s${far}]]`),
	).toEqual([whole, cut]);
});

const unwatched = <Column extends object>(column: Column) => column;
/** The flow of `use`, whose closures make none of their own. */
const flowIn = (irs: ReadonlyArray<FamilyIr>, watch = unwatched) =>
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
	);
const functionsIn = (source: string) =>
	loweredAll(source).filter(({ kind }) => kind !== "module");

test("a callback gets the same names whether a longer sum of its parameter was followed before it or after", () => {
	// Who calls a function is found once for all that ask. The sum is as long as a search
	// goes, so its reader asks for the callers with nothing left to follow them.
	const sum = many(SOURCE_PATH_LENGTH, (at) => `q.a${at}`, " + ");
	const namesOf = (reads: string) =>
		flowIn(
			functionsIn(
				`export function use(q) { let run = (cb) => cb("fetch"); if (q()) run = (cb) => cb("URL"); const set = (name) => { ${reads} }; run(set); }`,
			),
		).global.map(({ name }) => name);
	const alone = namesOf("globalThis[name];");
	expect(alone).toEqual(["URL", "fetch"]);
	expect(namesOf(`globalThis[name]; globalThis[name + ${sum}];`)).toEqual(alone);
	expect(namesOf(`globalThis[name + ${sum}]; globalThis[name];`)).toEqual(alone);
});

describe("a captured variable that many operations store and read", () => {
	test.each<readonly [name: string, source: Source]>([
		[
			"when two of them take the value of each other",
			(count) =>
				`export function use(q) { let cur = null, prev = null; const get = () => cur; ${many(count, (at) => `prev = cur; cur = q(${at}, prev); if (!cur) cur = prev;`)} return [get, () => prev] }`,
		],
		[
			"when each of many takes the value of the one before",
			(count) =>
				`export function use() { let v0 = "a"; ${many(count, (at) => `let v${at + 1};`)} return [${many(count, (at) => `() => { v${at + 1} = v${at}; globalThis[v${at + 1}] },`)}] }`,
		],
		[
			"when a closure lets go of the results that it holds",
			(count) =>
				`export function use(q) { let cur; ${many(count, (at) => `cur = q(${at}); q(); cur.x;`)} return [() => cur, (next) => { cur = next }] }`,
		],
	])("is followed once %s", (_, source) => {
		expectProportional((count) => {
			const irs = functionsIn(source(count));
			const looks = countLooks((watch) => void flowIn(irs, watch));
			return looks / irs.reduce((sum, ir) => sum + sizeOf(ir), 0);
		});
	});

	/** The keys that `use` reads of the global object, for those it knows something of. */
	const keysOf = (body: string) =>
		(flowIn(functionsIn(`export function use(q) { ${body} }`)).flow?.global ?? []).map(
			([, key]) => key,
		);

	test("holds what the other one does, whichever of the two is read first", () => {
		const stores = `let a = globalThis.one, b = globalThis.two; q(() => [a, b]); if (q()) a = b; if (q()) b = a;`;
		const either = ["#one", "#two"];
		expect(keysOf(`${stores} globalThis[a]; globalThis[b];`)).toEqual([either, either]);
		expect(keysOf(`${stores} globalThis[b]; globalThis[a];`)).toEqual([either, either]);
	});

	test("holds the same after a search that ended before it knew the variable", () => {
		const name = many(SOURCE_PATH_LENGTH - 1, (at) => `m${at}`, ".");
		const stores = `let a = globalThis.${name}, b = a; q(() => [a, b]); if (q()) a = b; if (q()) b = a;`;
		// Three more names are too far from the first, which leaves that key unknown.
		expect(keysOf(`${stores} globalThis[b.x.y.z];`)).toEqual([]);
		for (const reads of ["globalThis[b.x.y.z]; globalThis[a];", "globalThis[a];"])
			expect(keysOf(`${stores} ${reads}`)).toEqual([[`#${name}`]]);
	});

	test("isn't lost because a value that is lost was stored in it too", () => {
		const { flow } = flowIn(
			functionsIn(
				`export function use(lose, keep, q) { let read, lost; q(() => read.x); const both = lose(); read = both; lost = both; read = keep(); return () => [lost] }`,
			),
		);
		const [losing, keeping] = flow!.functions!.use!.parameters!;
		expect(losing).toBe(0);
		expect(keeping).toEqual([["call", [], [[".", "x", 0]]]]);
	});
});

describe("uses shared by values in a captured variable", () => {
	const wide = [128, 512] as const;
	const namedParameterReads: Source = (count) =>
		`export function use(q) { let cur; ${many(count, (at) => `q((p) => { cur = p; }); q(() => { cur.x${at}; });`)} }`;

	test.each<readonly [name: string, source: Source, sizes: readonly [number, number]]>([
		[
			"functions called through the variable",
			(count) =>
				`export function use(q) { let fn; ${many(count, (at) => `if (q(${at})) fn = (key) => { globalThis[key]; return ${at}; };`)} return [${many(count, (at) => (at % 4 === 0 ? "() => fn()," : `() => fn("k${at % 9}"),`))}] }`,
			wide,
		],
		[
			"results read in the caller and its closures",
			(count) =>
				`export function use(q) { let cur; const read = () => { cur.x; }; ${many(count, (at) => `cur = q(${at}); cur.x;`)} read(); q(() => { cur.y; }); }`,
			wide,
		],
		[
			"results read by separate closures",
			(count) =>
				`export function use(q) { let cur; ${many(count, (at) => `cur = q(${at}); q(() => { cur.x${at}; });`)} }`,
			wide,
		],
		["parameters with distinct property reads", namedParameterReads, wide],
		[
			"arrays iterated through the variable",
			(count) =>
				`export function use(q) { let list = ["a"]; const read = () => { for (const key of list) globalThis[key]; }; ${many(count, (at) => `if (q(${at})) list = ["k${at % 5}"]; for (const key of list) globalThis[key];`)} return read; }`,
			[12, 40],
		],
	])("take proportional work for %s", (_, source, sizes) => {
		expectProportional((count) => {
			const irs = functionsIn(source(count));
			const looks = countLooks((watch) => void flowIn(irs, watch));
			return looks / irs.reduce((sum, ir) => sum + sizeOf(ir), 0);
		}, sizes);
	});

	test("take proportional stored space for parameters with distinct property reads", () => {
		expectProportional(
			(count) =>
				JSON.stringify(flowIn(functionsIn(namedParameterReads(count)))).length / count,
			wide,
		);
	});

	test("find the same origins for each member of a cycle together or alone", () => {
		let seed = 0x4af9;
		const next = (bound: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return (seed >>> 8) % bound;
		};
		for (let sample = 0; sample < 40; sample++) {
			const count = 3 + next(5);
			const vars = Array.from({ length: count }, (_, at) => `v${at}`);
			const order = [...vars];
			for (let at = order.length - 1; at > 0; at--) {
				const other = next(at + 1);
				[order[at], order[other]] = [order[other]!, order[at]!];
			}
			const stores = many(count, (at) => `let ${vars[at]} = globalThis.key${at};`);
			const move = (to: string, from: string) =>
				`q(() => { const copy = ${from}; ${to} = copy; });`;
			const copies = order.map((name, at) => move(name, order[(at + 1) % count]!));
			const extra = many(next(count), () => move(vars[next(count)]!, vars[next(count)]!));
			const source = (read: ReadonlyArray<string>) =>
				`export function use(q) { ${stores} ${copies.join(" ")} ${extra} ${read.map((name) => `globalThis[${name}];`).join(" ")} }`;
			const keys = (program: string) =>
				(flowIn(functionsIn(program)).flow?.global ?? []).flatMap((use) =>
					use[0] === "[" ? [use[1]] : [],
				);
			const together = source(vars);
			const alone = vars.map((name) => keys(source([name]))[0]);
			expect(keys(together), together).toEqual(alone);
		}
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

describe("analyzing a module looks at each of its names a few times", () => {
	const objects = (count: number) =>
		many(count, (at) => `export const o${at} = { value: ${at} };`);
	test.each<readonly [name: string, source: Source]>([
		["when it exports constant objects", objects],
		[
			"when it exports them under second names",
			(count) =>
				`${objects(count)} ${many(count, (at) => `const a${at} = o${at};`)} export { ${many(count, (at) => `a${at},`)} }`,
		],
		[
			"when it has constants of its own next to its exports",
			(count) =>
				`${many(count, (at) => `const c${at} = ${at};`)} ${many(count, (at) => `export function f${at}() { return c${at} }`)}`,
		],
	])("%s", (_, source) => {
		expectProportional((count) => {
			const files = new Map([["main.js", source(count)]]);
			return countLooks(() => void analyzeProgram(files, "main.js")) / count;
		});
	});
});

test("the constants of an object are read without going through the others", () => {
	expectProportional((count) => {
		const source = `const table = { ${many(count, (at) => `k${at}: ${at},`)} };\nexport function use() { return [${many(count, (at) => `table.k${at},`)}] }`;
		const modules = analyzeProgram(new Map([["main.js", source]]), "main.js");
		const main = modules.get("main.js")!;
		const outlines = new Map([["main.js", main.outline]]);
		const scope = programScope(solveProgram("main.js", outlines, resolveSpecifier));
		const summary = main.outline.families.find(({ name }) => name === "use")!;
		const looks = countLooks(() => {
			const { inputs } = familyInputs(main.outline, summary, false, scope)!;
			expect(inputs.objects?.[0]?.fields).toHaveLength(count);
			planFamily(main, "use", inputs);
		});
		return looks / count;
	});
});

test("choosing entries looks once at the functions that return what another one made", () => {
	expectProportional((count) => {
		const source = `${many(count, (at) => `function f${at}(a) { return a > ${at} ? { x: a } : f${at + 1}(a) }`)} function f${count}(a) { return { x: a } } export function use(a) { return f0(a).x }`;
		const { outline } = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
			"main.js",
		)!;
		const written = outline.families.filter(({ entry }) => entry === undefined);
		const looks = countLooks(() => {
			const chosen = privateEntries(written, calleesWithin(outline), LIMITS.standard);
			expect(chosen).toHaveLength(count + 1);
		});
		return looks / count;
	});
});
