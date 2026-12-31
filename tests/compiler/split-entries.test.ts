import { describe, expect, test } from "vitest";
import { isGuardedCall, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import { calledSymbol } from "../../src/compiler/plan.ts";
import type { FamilyPlan } from "../../src/compiler/plan.ts";
import { ANY, Type } from "../../src/compiler/value-types.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { countPaths } from "./paths.ts";
import { planUse } from "./program.ts";

/**
 * Owner: J, objects that travel over a call as their fields. Neither side has to know what the
 * other does with one: each makes it again where a path of its own needs it. Calls that have
 * to find out first which function they call take part as well.
 */

/** The function behind an operation that calls a known one, once a guard has found it. */
function calledBy(plan: FamilyPlan, at: number): string | undefined {
	const op = plan.ir.op[at]!;
	return op === Op.Call || isGuardedCall(op)
		? calledSymbol(plan, plan.ir.a[at]!)
		: undefined;
}
const callsEntry = (plan: FamilyPlan, at: number) =>
	calledBy(plan, at)?.endsWith("_3afields") === true;

/** Nothing copies a function as long as this, since a copy would do without its objects as well. */
const works = "seen = seen * 3 + 1; ".repeat((2 * LIMITS.standard.copyOnce) / 3);

/** What the ways through `use` do, and those through the entry that it calls. */
function sidesOf(source: string) {
	const use = planUse({ "main.js": `let seen = 0\n${source}` });
	const entry = [...use.ir.op.keys()].find((at) => callsEntry(use, at));
	const plans = {
		use,
		entry: entry === undefined ? undefined : use.planOf(calledBy(use, entry)!),
	};
	verifySsa(use.ir);
	if (plans.entry) verifySsa(plans.entry.ir);
	return plans;
}

const objects = ({ op }: FamilyIr) => [...op].filter((code) => code === Op.Object).length;

const CALLS = [
	Op.CallMethod,
	Op.CallValue,
	Op.GuardedCallMethod,
	Op.GuardedCallValue,
] as const;

/** How often each way through a plan calls an entry, calls anything else and makes an object. */
const pathsOf = (plan: FamilyPlan) =>
	countPaths(plan.ir, {
		entries: (at) => callsEntry(plan, at),
		others: (at) =>
			(CALLS as ReadonlyArray<number>).includes(plan.ir.op[at]!) && !callsEntry(plan, at),
		objects: (at) => plan.ir.op[at] === Op.Object,
	});

type Case = readonly [name: string, source: string];

describe("a call makes no object to pass or to take apart when its function has the entry", () => {
	test.each<Case>([
		[
			"for an argument that the function reads",
			`class Store { add(item, options) { ${works} return options.size + options.more + item } }
const store = new Store()
export const use = (i) => store.add(i, { size: i, more: 1 })`,
		],
		[
			"for a name that the object lacks",
			`class Store { add(item, options) { ${works} return options.size + (options.more ?? 1) + item } }
const store = new Store()
export const use = (i) => store.add(i, { size: i })`,
		],
		[
			"for an argument that the function keeps on some path",
			`const kept = []
class Store { add(item, options) { ${works} if (options.keep) kept.push(options); return options.size + item } }
const store = new Store()
export const use = (i) => store.add(i, { size: i, keep: i > 5 })`,
		],
		[
			"for one behind more parameters than registers of the caller that it can test",
			`class Store { add(a, b, c, d, e, options) { ${works} return options.size + a + b + c + d + e } }
const store = new Store()
export const use = (i) => store.add(1, 2, 3, 4, i, { size: i })`,
		],
		[
			"for a result on one of its paths",
			`class Scanner { next(limit) { ${works} if (this.at > limit) return null; return { start: this.at, end: limit } } }
const scanner = new Scanner()
export function use(limit) { const token = scanner.next(limit); if (token === null) return -1; return token.end - token.start }`,
		],
		[
			"for an argument and the result",
			`class Matcher { test(input, { glob, dot }) { ${works} if (input === "") return { isMatch: false, output: "" }; return { isMatch: input === glob, output: dot ? input : glob } } }
const matcher = new Matcher()
export function use(input, glob) { const { isMatch, output } = matcher.test(input, { glob, dot: true }); return isMatch ? output : input }`,
		],
	])("%s", (_, source) => {
		const { use, entry } = sidesOf(source);
		const paths = pathsOf(use);
		expect(paths.some(({ entries }) => entries > 0)).toBe(true);
		for (const { entries, objects } of paths) if (entries > 0) expect(objects).toBe(0);
		expect(entry).toBeDefined();
	});
});

test("a method that several classes have gets the fields in each of them", () => {
	const { use } = sidesOf(`class Square { area({ w, h }) { ${works} return w * h } }
class Circle { area({ w, h }) { ${works} return w * w * 3 + h } }
export const shapes = [new Square(), new Circle()]
export function use(all, h) { let sum = 0; for (const shape of all) sum += shape.area({ w: sum, h }); return sum }`);
	const called = [...use.ir.op.keys()].flatMap((at) =>
		callsEntry(use, at) ? [calledBy(use, at)] : [],
	);
	expect(new Set(called).size).toBe(2);
	for (const { entries, objects } of pathsOf(use))
		if (entries > 0) expect(objects).toBe(0);
});

test("a function that calls itself hands the fields on without an object", () => {
	const { entry } = sidesOf(`function write(node, options) {
	${works}
	if (node === null) return { text: "~", empty: true };
	let body = "";
	for (const key in node) body += write(node[key], { nested: true }).text;
	return { text: options.nested ? "(" + body + ")" : body, empty: body === "" }
}
export function use(node) { const { text, empty } = write(node, {}); return empty ? "none" : text }`);
	expect(objects(entry!.ir)).toBe(0);
});

describe("the function makes the object that it got as fields only where", () => {
	test.each<Case>([
		[
			"it keeps it",
			`class Store { add(item, options) { ${works} if (options.keep) kept.push(options); return options.size + item } }`,
		],
		[
			"it calls something with it",
			`class Store { add(item, options) { ${works} if (options.keep) item(options); return options.size } }`,
		],
	])("%s", (_, callee) => {
		const { entry } = sidesOf(`const kept = []
${callee}
const store = new Store()
export const use = (i) => store.add(i, { size: i, keep: i > 5 })`);
		const paths = pathsOf(entry!);
		expect(new Set(paths.map(({ others }) => others > 0))).toEqual(
			new Set([true, false]),
		);
		for (const { others, objects } of paths) expect(objects).toBe(others);
	});

	test("it returns it, whatever the caller does with it", () => {
		const { use, entry } = sidesOf(`class Store {
	add(item, options) { ${works} if (options.keep) return options; return options.size + item }
}
const store = new Store()
export const use = (i) => store.add(i, { size: i, keep: i > 5 })`);
		expect(new Set(pathsOf(entry!).map(({ objects }) => objects))).toEqual(
			new Set([0, 1]),
		);
		for (const { entries, objects } of pathsOf(use)) expect(objects).toBe(1 - entries);
	});
});

test("the caller makes the result that it got as fields only where it keeps it", () => {
	const { use } = sidesOf(`class Scanner {
	next(limit) { ${works} if (this.at > limit) return null; return { start: this.at, end: limit } }
}
const scanner = new Scanner()
export function use(limit, kept) {
	const token = scanner.next(limit)
	if (token === null) return -1
	if (token.start === 0) kept.push(token)
	return token.end - token.start
}`);
	const taking = pathsOf(use).filter(({ entries }) => entries > 0);
	expect(new Set(taking.map(({ objects }) => objects))).toEqual(new Set([0, 1]));
	for (const { others, objects } of taking) expect(objects).toBeLessThanOrEqual(others);
});

test("a function that returns what it got or a literal around it leaves the literal out", () => {
	const { use, entry } =
		sidesOf(`function interop(module) { ${works} return module.wrapped ? module : { value: module } }
export const use = (module) => interop(module).value`);
	expect(objects(use.ir) + objects(entry!.ir)).toBe(0);
});

test("a function of another module takes the fields as well", () => {
	const store = `let seen = 0
class Store { add(item, options) { ${works} if (options.keep) kept.push(options); return options.size + item } }
export const store = new Store()
export const twice = (i) => store.add(i, { size: i, keep: false }) * 2`;
	const use = planUse({
		"main.js": `import { store } from "./store.js"
export const use = (i) => store.add(i, { size: i, keep: i > 5 })`,
		"store.js": store,
	});
	verifySsa(use.ir);
	const taking = pathsOf(use).filter(({ entries }) => entries > 0);
	expect(taking.length).toBeGreaterThan(0);
	for (const { objects } of taking) expect(objects).toBe(0);
});

describe("a call passes the object itself when", () => {
	const adds = `class Store { add(item, options) { ${works} if (options.keep) kept.push(options); return options.size + item } }`;
	test.each<Case>([
		[
			"it still has the object that the function may keep",
			`${adds}
const store = new Store()
export function use(i) { const o = { size: i, keep: i > 5 }; return [store.add(i, o), o] }`,
		],
		[
			"it passes the object twice",
			`class Store { add(item, options) { ${works} if (options.keep) kept.push(options, item); return options.size } }
const store = new Store()
export function use(i) { const o = { size: i, keep: i > 5 }; return store.add(o, o) }`,
		],
		[
			"the object has a getter",
			`${adds}
const store = new Store()
export const use = (i) => store.add(i, { get size() { return i }, keep: i > 5 })`,
		],
		[
			"the function reads a field that every object inherits",
			`class Store { add(item, options) { ${works} return options.size + options.toString } }
const store = new Store()
export const use = (i) => store.add(i, { size: i })`,
		],
		[
			"the function sees its arguments",
			`class Store { add(item, options) { ${works} return options.size + arguments.length } }
const store = new Store()
export const use = (i) => store.add(i, { size: i })`,
		],
		[
			"nothing of the function gets by without it",
			`class Store { add(item, options) { ${works} kept.push(options); return options.size } }
const store = new Store()
export const use = (i) => store.add(i, { size: i })`,
		],
	])("%s", (_, source) => {
		const { use, entry } = sidesOf(`const kept = []\n${source}`);
		expect(entry).toBeUndefined();
		for (const { objects } of pathsOf(use)) expect(objects).toBe(1);
	});
});

test("a call without room for the fields takes the result for the object that it is", () => {
	const calls = Array.from(
		{ length: LIMITS.standard.growth.least / 12 },
		(_, at) =>
			`const o${at} = things[(i + ${at}) % 2].make(i); if (o${at}) out.push(o${at}.b)`,
	);
	const { use } = sidesOf(`class One { make(i) { ${works} return { a: 5 + NaN } } }
class Two { make(i) { ${works} return { b: i } } }
const things = [new One(), new Two()]
export function use(i, out) { ${calls.join("\n")} }`);
	const ordinary = [...use.ir.op.keys()].filter(
		(at) => isGuardedCall(use.ir.op[at]!) && !callsEntry(use, at),
	);
	expect(ordinary.length).toBeGreaterThan(0);
	for (const at of ordinary) {
		const callee = use.ir.callees[use.ir.a[at]!]!;
		expect(("returns" in callee ? callee.returns : undefined) ?? ANY).not.toBe(
			Type.number,
		);
	}
});

describe("a function that suspends calls the entry of one that it made before", () => {
	const find = `const find = (at) => { ${works} if (at > 9) return; return { size: at, known } }`;
	test.each<Case>([
		[
			"after an await",
			`export async function use(known, load) { ${find}
const first = find(1); if (first?.known) return first.size
const later = find(await load()); return later?.size }`,
		],
		[
			"where a handler gets what an await throws",
			`export async function use(known, load) { ${find}
const first = find(1); if (first?.known) return first.size
try { return await load() } catch { const later = find(2); return later?.size } }`,
		],
		[
			"after a yield",
			`export function* use(known) { ${find}
const first = find(1); if (first?.known) return first.size
const later = find(yield 1); return later?.size }`,
		],
		[
			"after an await in a generator",
			`export async function* use(known, load) { ${find}
const first = find(1); if (first?.known) yield first.size
const later = find(await load()); yield later?.size }`,
		],
	])("%s", (_, source) => {
		expect(sidesOf(source).entry).toBeDefined();
	});
});

test("an entry that lacks nothing keeps the names in the order of the literal", () => {
	const { entry } = sidesOf(`const kept = []
class Store { add(item, options) { ${works} if (options.a) kept.push(options); return options.b } }
const store = new Store()
export const use = (i) => store.add(i, { z: i, b: 1, a: i > 5 })`);
	const made = entry!.ir.op.indexOf(Op.Object);
	expect(entry!.ir.literals[entry!.ir.a[made]!]!.map(({ name }) => name)).toEqual([
		"z",
		"b",
		"a",
	]);
});
