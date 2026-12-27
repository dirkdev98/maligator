import { describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { RUNTIME, runtime } from "../../src/compiler/runtime-operations.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { countPaths } from "./paths.ts";
import { planUse, sha256 } from "./program.ts";

/**
 * An array literal that only carries values is no array: constant indices, `length` and
 * destructuring get the values themselves, wherever they meet and whichever function reads
 * them. That rests on the iteration of arrays being the original one.
 */

function optimized(source: string, mutablePrimordials = false): FamilyIr {
	const options = {
		digest: sha256,
		...(mutablePrimordials ? { mutablePrimordials } : {}),
	};
	const ir = analyzeModule("main.js", "dependency", source, options).family("f");
	verifySsa(ir);
	return ir;
}

const ITERATION = new Set<number>(
	RUNTIME.flatMap(({ name }, at) =>
		/^(?:getIterator|iterator|arrayFrom|arraySpread|callSpread)/.test(name) ? [at] : [],
	),
);
/** What builds an array, reads one or iterates one, by name. */
const arrayOperations = ({ op, a }: FamilyIr) =>
	[...op].flatMap((code, at) =>
		code === Op.Runtime
			? ITERATION.has(a[at]!)
				? [RUNTIME[a[at]!]!.name]
				: []
			: code === Op.Array || code === Op.Destructure || code === Op.GetElement
				? [String(code)]
				: [],
	);
const ARRAY_FROM = runtime("arrayFrom");
const arrays = ({ op, a }: FamilyIr) =>
	[...op].filter(
		(code, at) => code === Op.Array || (code === Op.Runtime && a[at] === ARRAY_FROM),
	).length;

type Case = readonly [name: string, source: string];

describe("an array that never leaves its function is none", () => {
	test.each<Case>([
		[
			"read by constant index",
			"function f(a, b) { const p = [a(), b()]; return p[1] - p[0] }",
		],
		["counted", "function f(a) { return [a(), a()].length }"],
		["read past its end", "function f(a) { const p = [a()]; return p[3] }"],
		["written", "function f(a, b) { const p = [a, 1]; p[1] = b(); return p[1] + p[0] }"],
		[
			"joined",
			"function f(flag, a, b) { let p = [a, b]; if (flag) p = [b, a]; return p[0] - p[1] }",
		],
		[
			"replaced in every round of a loop",
			"function f(go) { let p = [0, 1]; while (go(p[0])) p = [p[1], p[0] + p[1]]; return p[1] }",
		],
		[
			"joined with a shorter one, then destructured",
			"function f(flag, a) { const p = flag ? [1, a] : [a]; const [x, y, z] = p; return x + p.length + y + z }",
		],
		[
			"destructured under another name",
			"function f(a, b) { const p = [a, b]; const q = p; const [x, , y = 1] = q; return x + y }",
		],
		[
			"in a private record",
			"function f(a, b) { const p = { at: [a, b], n: 1 }; const [x, y] = p.at; return x + y + p.n }",
		],
		[
			"read across a suspension",
			"async function f(a) { const p = [0, a]; while (p[0] < 3) { p[0]++; await a() } return p[0] }",
		],
	])("%s", (_, source) => {
		expect(arrayOperations(optimized(source))).toEqual([]);
	});
});

describe("a pattern binds the elements of a literal without the array", () => {
	test.each<Case>([
		["swap", "function f(a, b) { [a, b] = [b, a]; return a - b }"],
		[
			"defaults that run code",
			"function f(a) { const [x = a(), y = a()] = [a, null]; return y }",
		],
		[
			"members, whose references come first",
			"function f(o, k, v) { [o[k()], o.b] = [v(), v()] }",
		],
		[
			"patterns in patterns",
			"function f(a) { const [[x, y], { z }] = [[a(), 1], a()]; return x + y + z }",
		],
		[
			"in a try",
			"function f(a, b) { try { [a, b] = [b(), a()] } catch { return a } return b }",
		],
		[
			"spread among others",
			"function f(a, b) { const [x, y] = [a, ...[b]]; return x - y }",
		],
	])("%s", (_, source) => {
		expect(arrayOperations(optimized(source))).toEqual([]);
	});

	test("but makes the array that a rest element gets", () => {
		expect(
			arrays(optimized("function f(a, b) { const [x, ...y] = [a, b, 1]; return y }")),
		).toBe(1);
	});
});

describe("a method that only reads a short literal gets no array", () => {
	test.each<Case>([
		["includes", "function f(a, b, k) { return [a, b, 'c'].includes(k) }"],
		["indexOf", "function f(a, b, k) { return [a, b].indexOf(k) }"],
		["join", "function f(a, b) { return [a, b, 1].join('-') }"],
		["arguments spread from one", "function f(a, b) { return Math.max(...[a, b], 1) }"],
	])("%s", (_, source) => {
		expect(arrayOperations(optimized(source))).toEqual([]);
	});

	test.each<Case>([
		["a second argument", "function f(a, k) { return [a, 1].includes(k, 1) }"],
		["a separator that is no literal", "function f(a, s) { return [a, 1].join(s) }"],
		["a hole", "function f(k) { return [, 1].includes(k) }"],
		["an unknown spread", "function f(a, k) { return [1, ...a].includes(k) }"],
	])("but it does with %s", (_, source) => {
		expect(arrays(optimized(source))).toBe(1);
	});
});

describe("an array that something else may observe stays one", () => {
	test.each<Case>([
		[
			"a callback that receives it",
			"function f(a) { const p = [a, 1]; a(p); return p[0] }",
		],
		["a return", "function f(a) { const p = [a, 1]; p[0] = 2; return p }"],
		[
			"a comparison of its identity",
			"function f(a) { const p = [a]; return p === a || p[0] }",
		],
		["an unknown index", "function f(a, k) { const p = [a, 1]; return p[k] }"],
		[
			"an unknown index that is written",
			"function f(a, k) { const p = [a, 1]; p[k] = 2; return p[0] }",
		],
		[
			"a write past its end",
			"function f(a) { const p = [a]; p[1] = 2; return p.length }",
		],
		[
			"a write of its length",
			"function f(a) { const p = [a, 1]; p.length = 1; return p[1] }",
		],
		["a method", "function f(a) { const p = [a, 1]; return p.pop() + p.length }"],
		["the in operator", "function f(a) { const p = [a, 1]; return 1 in p }"],
		["a deletion", "function f(a) { const p = [a, 1]; delete p[0]; return p[0] }"],
		["itself as an element", "function f(a) { const p = [a]; p[0] = p; return p[0] }"],
		[
			"a join with a value of unknown origin",
			"function f(flag, a) { const p = flag ? [1, 2] : a; return p[0] }",
		],
	])("%s", (_, source) => {
		expect(arrays(optimized(source))).toBeGreaterThan(0);
	});

	test("as does one with a hole that is read", () => {
		expect(
			arrayOperations(optimized("function f(a) { const p = [a, , 1]; return p[1] }")),
		).not.toEqual([]);
	});
});

describe("a program that can replace the iteration of arrays keeps them", () => {
	test.each<Case>([
		["in a declaration", "function f(a, b) { const [x, y] = [a, b]; return x - y }"],
		["in an assignment", "function f(a, b) { [a, b] = [b, a]; return a - b }"],
		["in a search", "function f(a, k) { return [a, 1].includes(k) }"],
		["in arguments", "function f(a, b) { return a(...[b]) }"],
	])("%s", (_, source) => {
		expect(arrays(optimized(source, true))).toBeGreaterThan(0);
	});

	test("though not for what no replacement changes", () => {
		const read = "function f(a, b) { const p = [a, b]; return p[1] - p[0] + p.length }";
		expect(arrayOperations(optimized(read, true))).toEqual([]);
	});
});

describe("an assignment pattern takes the iterator's values at once", () => {
	const steps = (source: string) =>
		arrayOperations(optimized(source)).filter((name) => name === "iteratorStep").length;

	test("when only the function can see its names", () => {
		expect(steps("function f(g, a, b) { [a, b] = g(); return a - b }")).toBe(0);
	});

	test.each<Case>([
		["a closure", "function f(g, a) { const h = () => a; [a] = g(h); return h }"],
		[
			"a handler",
			"function f(g, a, b) { try { [a, b] = g() } catch { return a } return b }",
		],
		["a finally block", "function f(g, a, b) { try { [a, b] = g() } finally { g(a) } }"],
		["a constant", "function f(g, a) { const c = 1; [a, c] = g() }"],
		["a default that runs code", "function f(g, a) { [a = g()] = g(); return a }"],
	])("but one by one when %s could tell", (_, source) => {
		expect(steps(source)).toBeGreaterThan(0);
	});
});

describe("a loop over Object.entries needs neither the list nor its entries", () => {
	const ENTRIES = runtime("entriesIterator");
	const lists = (source: string, mutablePrimordials = false) => {
		const { op, a } = optimized(source, mutablePrimordials);
		return ![...op].some((code, at) => code === Op.Runtime && a[at] === ENTRIES);
	};
	const loop = "for (const [k, v] of Object.entries(o)) g(k, v)";

	test("of an object", () => {
		expect(lists(`function f(o, g) { ${loop} }`)).toBe(false);
	});

	test.each<Case>([
		["another Object is in scope", `function f(o, g, Object) { ${loop} }`],
		[
			"it asks for something else",
			"function f(o, g) { for (const [k, v] of Object.values(o)) g(k, v) }",
		],
		[
			"the arguments are spread",
			"function f(o, g) { for (const [k, v] of Object.entries(...o)) g(k, v) }",
		],
		[
			"the steps are awaited",
			"async function f(o, g) { for await (const [k, v] of Object.entries(o)) g(k, v) }",
		],
	])("unless %s", (_, source) => {
		expect(lists(source)).toBe(true);
	});

	test("unless the program can replace it", () => {
		expect(lists(`function f(o, g) { ${loop} }`, true)).toBe(true);
	});
});

describe("an array goes between functions as its elements", () => {
	const use = (source: string) => arrayOperations(planUse({ "main.js": source }).ir);

	test.each<Case>([
		[
			"that return one from several places",
			`function pair(text, at) { let end = at; while (text(end)) end++; if (end > 9) return [at, end]; return [end, 0] }
export function use(text) { const [from, to] = pair(text, 1); return to - from }`,
		],
		[
			"that get one",
			`function length(p, go) { let s = 0; while (go(s)) s += p[0] * p[1] + p.length; return s }
export function use(a, b, go) { return length([a, b], go) }`,
		],
		[
			"that get one of two, written after they met",
			`function length(p, go) { let s = 0; while (go(s)) s += p[0] * p[1] + p.length; return s }
export function use(a, b, go) { const p = a ? [a, 1] : [2, b]; p[0] = 5; return length(p, go) }`,
		],
		[
			"that destructure a parameter",
			`function sum([x, y], go) { let s = 0; while (go(s)) s += x * y; return s }
export function use(a, b, go) { return sum([a, b], go) }`,
		],
		[
			"that another function made",
			`function made(text, at) { let end = at; while (text(end)) end++; return [at, end] }
function pair(text, at) { let next = at; while (text(-next)) next++; return made(text, next) }
export function use(text) { const [from, to] = pair(text, 1); return to - from }`,
		],
		[
			"that one makes for the other",
			`function pair(text, at) { let end = at; while (text(end)) end++; return [at, end] }
function sum([x, y], go) { let s = 0; while (go(s)) s += x * y; return s }
export function use(text, go) { return sum(pair(text, 1), go) }`,
		],
	])("%s", (_, source) => {
		expect(use(source)).toEqual([]);
	});

	test("and a caller makes one only where it needs that", () => {
		const { ir } = planUse({
			"main.js": `function pair(text, at) { let end = at; while (text(end)) end++; return [at, end] }
export function use(text) { const p = pair(text, 1); if (p[1] > 9) text(p); return p[0] }`,
		});
		expect(arrays(ir)).toBe(1);
		const paths = countPaths(ir, {
			calls: (at) => ir.op[at] === Op.CallValue,
			arrays: (at) => ir.op[at] === Op.Array,
		});
		expect(new Set(paths.map(({ calls }) => calls > 0))).toEqual(new Set([true, false]));
		for (const { calls, arrays } of paths) expect(arrays).toBe(calls > 0 ? 1 : 0);
	});

	test("but one whose length is written is made, also where it is one of two", () => {
		const source = `function length(p, go) { let s = 0; while (go(s)) s += p[0] + p.length; return s }
export function use(a, b, go) { const p = a ? [a, 1] : [2, b]; p.length = 1; return length(p, go) }`;
		expect(use(source)).toEqual([String(Op.Array), String(Op.Array)]);
	});

	test("but one is made for a function that both iterates it and asks for its length", () => {
		const source = `function sum(p, go) { const [x, y] = p; let s = 0; while (go(s)) s += x * y; return s + p.length }
export function use(a, b, go) { return sum([a, b, a], go) }`;
		expect(use(source)).toEqual([String(Op.Array)]);
	});

	test("but an object that is no array comes back as itself to one that iterates it", () => {
		const source = `function pair(text, at) { let end = at; while (text(end)) end++; return { at, end } }
export function use(text) { const found = pair(text, 1); const [] = found; return found.end }`;
		expect(use(source)).toEqual([String(Op.Destructure)]);
	});

	test("but an object that is no array goes as itself to one that iterates it", () => {
		const source = `function sum([x, y], go) { let s = 0; while (go(s)) s += x * y; return s }
export function use(a, go) { return sum({ 0: a, 1: a, length: 2 }, go) }`;
		const { ir } = planUse({ "main.js": source });
		expect([...ir.op]).toContain(Op.Object);
	});
});
