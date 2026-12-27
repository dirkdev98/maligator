import { describe, expect, test } from "vitest";
import { familySymbol, MODULE_BODY } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import type { LimitsName } from "../../src/compiler/limits.ts";
import { planUse } from "./program.ts";

/**
 * Whether the function that calls an array method runs the callback itself, in a loop next
 * to the call. `PresentElement` is how only such a loop reads an element.
 */

type Case = readonly [name: string, source: string];

function loopsOf(source: string, limits: LimitsName = "standard"): number {
	return [...planUse({ "main.js": source }, { limits }).ir.op].filter(
		(op) => op === Op.PresentElement,
	).length;
}

/** The loops in a module that maps a list once after `statement`. */
function moduleLoops(statement: string): number {
	const { planOf } = planUse({
		"main.js": `export const use = () => names
${statement}
const names = [1, 2].map((item) => item + 1)`,
	});
	const { ir } = planOf(familySymbol("main.js", "entry", MODULE_BODY));
	return [...ir.op].filter((op) => op === Op.PresentElement).length;
}

describe("a callback written at the call runs in a loop of its caller", () => {
	test.each<Case>([
		["forEach", "list.forEach((item) => { other.push(item) })"],
		["some", "list.some((item) => item === other)"],
		["every", "list.every((item) => item === other)"],
		["find", "list.find((item) => item === other)"],
		["findIndex", "list.findIndex((item) => item === other)"],
		["findLast", "list.findLast((item) => item === other)"],
		["findLastIndex", "list.findLastIndex((item) => item === other)"],
		["map", "list.map((item) => item.name)"],
		["filter", "list.filter((item) => item !== other)"],
		["reduce", "list.reduce((sum, item) => sum + item, 0)"],
		["reduceRight", "list.reduceRight((sum, item) => sum + item, 0)"],
		[
			"a function expression with its own this",
			"list.map(function (item) { return this[item] }, other)",
		],
	])("%s", (_, call) => {
		expect(loopsOf(`export const use = (list, other) => ${call}`)).toBe(1);
	});

	test("in a base class field initializer ahead of constructor parameter binding", () => {
		expect(
			loopsOf(`export class use {
	field = [2, 4].map((item) => item + 1);
	constructor(option = false, required) {
		this.option = option;
		this.required = required;
	}
}`),
		).toBe(1);
	});

	test("around one that writes what it captures", () => {
		expect(
			loopsOf(`export function use(list) {
	let last
	list.forEach((item) => { last = item })
	return last
}`),
		).toBe(1);
	});

	test("around one that throws inside a try", () => {
		expect(
			loopsOf(`export function use(list) {
	try { list.forEach((item) => { if (item) throw item }) } catch (error) { return error }
}`),
		).toBe(1);
	});

	test("around those that throw inside a try whose handler reads what it changed", () => {
		expect(
			loopsOf(
				`export function use(list, other) {
	let at = "first"
	try {
		list.forEach((item) => { if (item) throw item })
		at = "second"
		other.forEach((item) => { if (item) throw item })
		at = "end"
		other()
	} catch (error) { return [at, error] }
}`,
				"wide",
			),
		).toBe(2);
	});
});

describe("the method keeps calling", () => {
	test.each<Case>([
		["a callback from elsewhere", "export const use = (list, other) => list.map(other)"],
		["an async callback", "export const use = (list) => list.map(async (item) => item)"],
		[
			"a generator",
			"export const use = (list) => list.map(function* (item) { yield item })",
		],
		[
			"a callback that looks at its arguments",
			"export const use = (list) => list.map(function () { return arguments.length })",
		],
		[
			"a callback that gathers its arguments",
			"export const use = (list) => list.map((...all) => all.length)",
		],
		[
			"a reduction that starts with an element",
			"export const use = (list) => list.reduce((sum, item) => sum + item)",
		],
		[
			"a callback of a size that repeats too much code",
			`export const use = (list, other) => list.map((item) => {
	${"other.push(item.name + item.kind);".repeat(20)}
})`,
		],
		[
			"a method that isn't one of arrays",
			"export const use = (list) => list.visit((item) => item)",
		],
	])("%s", (_, source) => {
		expect(loopsOf(source)).toBe(0);
	});

	test("a call that a module makes once, also after a loop", () => {
		expect(moduleLoops("for (const name of [1, 2]) console.log(name)")).toBe(0);
	});
});

test("a call that a module repeats gets a loop", () => {
	expect(
		moduleLoops(
			"for (const list of [[1], [2]]) console.log(list.map((item) => item + 1))",
		),
	).toBe(1);
});

test("only the first of two calls that share a callback gets a loop", () => {
	const { ir } = planUse({
		"main.js": `export function use(list, other) {
	const callback = (item) => item === 1
	return [list.some(callback), other.some(callback)]
}`,
	});
	const receivers = [...ir.op.keys()].flatMap((at) =>
		ir.op[at] === Op.PresentElement ? [ir.a[at]!] : [],
	);
	expect(receivers.map((receiver) => [ir.op[receiver], ir.a[receiver]])).toEqual([
		[Op.Param, 0],
	]);
	const other = ir.op.findIndex((op, at) => op === Op.Param && ir.a[at] === 1);
	expect(other).toBeGreaterThanOrEqual(0);
	expect(
		ir.op.some((op, at) => {
			const read = ir.a[at]!;
			return (
				op === Op.CallMethod &&
				ir.operands[ir.b[at]!] === other &&
				ir.op[read] === Op.GetNamed &&
				ir.names[ir.b[read]!] === "some"
			);
		}),
	).toBe(true);
});

describe("loops of callbacks and copies of functions share the growth of their caller", () => {
	const calls = (method: string, callback: (at: number) => string) =>
		Array.from({ length: 16 }, (_, at) => `list.${method}(${callback(at)})`).join("\n");

	test.each<readonly [name: string, source: (method: string) => string]>([
		[
			"many small callbacks",
			(method) =>
				`export function use(list, other) { ${calls(method, (at) => `(item) => { other(item, ${at}) }`)} }`,
		],
		[
			"callbacks that throw inside a try",
			(method) =>
				`export function use(list, other) { try { ${calls(method, () => "(item) => { if (item) throw item }")} } catch (error) { return error } }`,
		],
		[
			"callbacks that call a function worth a copy",
			(method) => `function sum(record) { return record.a + record.b + record.c }
export function use(list, other) { ${calls(method, () => "(item) => { other(sum(item)) }")}
	return [${"sum(other), ".repeat(8)}] }`,
		],
	])("%s", (_, source) => {
		const { ir } = planUse({ "main.js": source("forEach") });
		const kept = planUse({ "main.js": source("visit") }, { keepCalls: true }).ir;
		expect(ir.op).toContain(Op.PresentElement);
		expect(ir.length - kept.length).toBeLessThanOrEqual(LIMITS.standard.growth.looping);
	});

	test("what a loop repeats goes first, also when it is larger", () => {
		const { ir } = planUse({
			"main.js": `export function use(list, other) {
	${calls("forEach", (at) => `(item) => { other(item, ${at}) }`)}
	for (const inner of list) inner.forEach((item) => { other.repeated(item, item + 1) })
}`,
		});
		expect(ir.names).toContain("repeated");
	});
});
