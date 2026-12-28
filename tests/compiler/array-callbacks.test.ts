import { describe, expect, test } from "vitest";
import { OptionalRevisits } from "../../src/compiler/analysis.ts";
import { describeCalls } from "../../src/compiler/calls.ts";
import { Op } from "../../src/compiler/ir.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { analyzeProgram, planUse, watched } from "./program.ts";

/**
 * Owner: G2, one call decision for the Array methods that take a callback. Every function
 * takes its arguments in registers, so the compiler decides one thing: whether a callback
 * that `use` passes gets an entry for Numbers, which its definition row then names.
 */

type Case = readonly [name: string, source: string];

/** The kinds of the entry that the row of `callback` names, or nothing. */
function numbersEntry(source: string, files: Readonly<Record<string, string>> = {}) {
	const { symbolOf, planOf } = planUse({ "main.js": source, ...files });
	const { numbers } = planOf(symbolOf("callback"));
	const program = analyzeProgram(
		new Map(Object.entries({ "main.js": source, ...files })),
		"main.js",
	);
	// An entry that no row names would be code that nothing runs.
	const entries = [...program.values()].flatMap(({ outline }) =>
		outline.families.filter(({ entry }) => entry !== undefined),
	);
	expect(entries).toHaveLength(numbers === undefined ? 0 : 1);
	if (numbers === undefined) return undefined;
	const { ir, reported } = planOf(numbers);
	expect(reported).toBe(symbolOf("callback"));
	expect(ir.signature!.returns).toBe(Type.number);
	return ir.signature!.parameters.map((kinds) => kinds === Type.number);
}

describe("a callback that computes with what it gets has an entry for Numbers", () => {
	test.each<Case>([
		[
			"a function expression in place",
			"export const use = (list) => list.reduce(function callback(sum, item) { return sum + item }, 0)",
		],
		[
			"a declaration",
			`function callback(p, q) { return p * 2 + q }
export const use = (list) => list.reduceRight(callback)`,
		],
		[
			"a constant",
			`const callback = (left, right) => left - right
export const use = (list) => list.toSorted(callback)`,
		],
		[
			"a local that holds it",
			`function callback(left, right) { return right - left }
export function use(list) { const order = callback; return list.sort(order) }`,
		],
		[
			"a method of an object",
			`const orders = { callback(left, right) { return left < right ? -1 : left > right ? 1 : 0 } }
export const use = (list) => list.sort(orders.callback)`,
		],
		[
			"one that captures",
			`export const use = (list, scale) => {
	return list.reduce(function callback(sum, item) { return sum + item * +scale }, 0)
}`,
		],
	])("%s", (_, source) => {
		expect(numbersEntry(source)).toEqual([true, true]);
	});

	test("of the index too, which only a reduction passes", () => {
		const source = (method: string) =>
			`export const use = (list) => list.${method}(function callback(sum, item, at) { return sum + item * at }, 0)`;
		expect(numbersEntry(source("reduce"))).toEqual([true, true, true]);
		expect(numbersEntry(source("sort"))).toBeUndefined();
	});
});

test("an entry for Numbers copies a small function that its callback calls", () => {
	const { symbolOf, planOf } = planUse({
		"main.js": `const square = (value) => value * value
export const use = (list) => list.reduce(function callback(sum, item) { return sum - item + +square(item) }, 0)`,
	});
	const { op } = planOf(planOf(symbolOf("callback")).numbers!).ir;
	expect([...op].filter((one) => one === Op.Call || one === Op.Mul)).toEqual([Op.Mul]);
});

describe("a callback keeps its public entry alone", () => {
	const passed = (method: string, callback: string): Case => [
		callback,
		`export const use = (list) => list.${method}(function callback${callback})`,
	];
	test.each<Case>([
		passed("sort", "(left, right) { return left.at - right.at }"),
		passed("reduce", "(all, item) { return `${all}${item}` }"),
		passed(
			"reduce",
			"(longest, item) { return longest.size < item.size ? item : longest }",
		),
		passed("reduce", "(sum, item) { return item > 1 ? sum + item : 'none' }"),
		passed("reduce", "(sum, item) { return sum + item + arguments.length }"),
		passed("reduce", "(sum, ...items) { return sum + 1 + items.length }"),
		passed("reduce", "(sum, item, at, list) { return sum + item * at * list.length }"),
		passed("reduce", "(sum, item, unused) { return sum + item }"),
		passed("reduce", "(sum) { return sum * 2 }"),
		passed("map", "(item, at) { return item * at }"),
	])("%s", (_, source) => {
		expect(numbersEntry(source)).toBeUndefined();
	});

	test("when it is async", () => {
		expect(
			numbersEntry(
				"export const use = (list) => list.reduce(async function callback(sum, item) { return sum + item })",
			),
		).toBeUndefined();
	});

	test("when it is large for the one call that asks", () => {
		const steps = Array.from({ length: 12 }, (_, at) => `sum = sum * ${at + 2} + item`);
		expect(
			numbersEntry(
				`export const use = (list) => list.reduce(function callback(sum, item) { ${steps.join("; ")}; return sum })`,
			),
		).toBeUndefined();
	});

	test("when nothing says that it is the one passed", () => {
		const callback = "function callback(left, right) { return left - right }\n";
		expect(
			numbersEntry(`${callback}export const use = (list, order) => list.sort(order)
export const order = callback`),
		).toBeUndefined();
		expect(
			numbersEntry(`${callback}function other(left, right) { return right - left }
export const use = (list, down) => list.sort(down ? other : callback)`),
		).toBeUndefined();
	});

	test("when another module passes it, which the module that declares it can't see", () => {
		expect(
			numbersEntry(
				`import { callback } from "./order.js"
export const use = (list) => list.sort(callback)`,
				{ "order.js": "export function callback(left, right) { return left - right }" },
			),
		).toBeUndefined();
	});
});

describe("callbacks that call each other", () => {
	const up = (otherwise: string) =>
		`function up(l, r) { return l - r > 9 ? (down(r - 1, l - 1) < 0 ? 1 : -1) : ${otherwise} }`;
	const down =
		"function down(l, r) { return r - l > 9 ? (up(r - 1, l - 1) < 0 ? 1 : -1) : r - l }";
	const use = "export const use = (list) => [list.toSorted(up), list.toSorted(down)]";
	/** The entries that a builtin calls, by function. */
	const entries = (...declarations: ReadonlyArray<string>) =>
		analyzeProgram(new Map([["main.js", declarations.join("\n")]]), "main.js")
			.get("main.js")!
			.outline.families.filter(({ entry }) => entry?.callback)
			.map(({ name }) => name)
			.toSorted();

	test("get one entry each, in whatever order they are declared", () => {
		expect(entries(up("l - r"), down, use)).toEqual(["down:numbers", "up:numbers"]);
		expect(entries(use, down, up("l - r"))).toEqual(["down:numbers", "up:numbers"]);
	});

	test("lose only the entry of the one that stops giving a Number", () => {
		expect(entries(up("'less'"), down, use)).toEqual(["down:numbers"]);
		expect(entries(use, down, up("'less'"))).toEqual(["down:numbers"]);
	});
});

test("a caller looks for its callbacks within a quarter of its operations", () => {
	const entries = (sorts: number) => {
		const orders = Array.from({ length: sorts }, (_, at) => at);
		const source = `${orders.map((at) => `const order${at} = (left, right) => left - right * ${at}`).join("\n")}
export const use = (list) => [${orders.map((at) => `list.sort(order${at})`).join(", ")}]`;
		const outlines = analyzeProgram(new Map([["main.js", source]]), "main.js").values();
		return [...outlines].flatMap(({ outline }) =>
			outline.families.filter(({ entry }) => entry !== undefined),
		).length;
	};
	expect(entries(4)).toBe(4);
	const found = entries(100);
	expect(found).toBeGreaterThan(4);
	expect(found).toBeLessThan(100);
});

describe("a search for one callback reads no more than is left", () => {
	const many = Array.from({ length: 60 }, (_, at) => at);
	const sources: ReadonlyArray<Case> = [
		[
			"through the branches of its owner",
			`let order = down; ${many.map((at) => `if (which === ${at}) order = up;`).join(" ")}
	const kept = order; return () => list.sort(kept)`,
		],
		[
			"through the stores to a context",
			`let order = up; ${many.map((at) => `if (which === ${at}) list.push(() => { order = up });`).join(" ")}
	return () => list.sort(order)`,
		],
		[
			"through the objects its method was stored on",
			`const object = { order: up, ${many.map((at) => `m${at}() { return ${at} }`).join(", ")}, use() { return list.sort(this.order) } }
	return object`,
		],
	];
	test.each(sources)("%s", (_, body) => {
		const module = analyzeProgram(
			new Map([
				[
					"main.js",
					`export function outer(list, which) {
	const up = (left, right) => left - right, down = (left, right) => right - left
	${body}
}`,
				],
			]),
			"main.js",
		).get("main.js")!;
		const search = (revisits: number) => {
			let reads = 0;
			const quotas: Array<OptionalRevisits> = [];
			const described = describeCalls(
				new Map(
					module.outline.families.map(({ name, owner }) => {
						const ir = module.family(name);
						const op = watched(ir.op, () => reads++);
						const quota = new OptionalRevisits(revisits);
						quotas.push(quota);
						return [name, { ir: { ...ir, op }, owner, revisits: quota }];
					}),
				),
			);
			const found = [...described.values()].some(({ calls }) => calls.callbacks);
			const paid = quotas.reduce((sum, { left }) => sum + revisits - left, 0);
			return { found, reads, paid };
		};
		const none = search(0).reads;
		const ample = search(1000);
		expect(ample.found).toBe(true);
		// What a value can be is an answer of its family, which a search finds made. So the
		// search reads next to nothing itself, and pays for what it looks through all the same.
		expect(ample.paid).toBeGreaterThan(60);
		for (const left of [1, 8, 40]) {
			expect(search(left).found).toBe(false);
			expect(search(left).reads - none, `with ${left} left`).toBeLessThanOrEqual(left);
		}
	});
});
