import { describe, expect, test } from "vitest";
import { Op, OP_NAMES } from "../../src/compiler/ir.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import type { LimitsName } from "../../src/compiler/limits.ts";
import { planUse } from "./program.ts";

/** Which calls of a function that the compiler knows give way to its body. */

type Case = readonly [name: string, source: string];

const CALLS: ReadonlySet<number> = new Set([
	Op.CallValue,
	Op.CallMethod,
	Op.GuardedCallValue,
	Op.GuardedCallMethod,
]);

const plan = (source: string, limits: LimitsName = "standard") =>
	planUse({ "main.js": `export ${source}` }, { limits, keepCalls: true });

/** The calls that `use` still makes, and whether each can only reach the function it names. */
function calls(source: string) {
	const { ir } = plan(source);
	return [...ir.op].flatMap((op, at) => {
		if (!CALLS.has(op)) return [];
		const callee = ir.callees[ir.a[at]!];
		const isGuarded = op === Op.GuardedCallValue || op === Op.GuardedCallMethod;
		return [isGuarded && callee?.kind === "symbol" && callee.certain === true];
	});
}

/** What `use` still does for the functions that it makes. */
function closures(source: string): Array<string> {
	const made: ReadonlyArray<number> = [Op.Closure, Op.Captures, Op.CaptureStore];
	return [...plan(source).ir.op]
		.filter((op) => made.includes(op))
		.map((op) => OP_NAMES[op]!);
}

describe("a small function of the declaration runs in the one that calls it", () => {
	test.each<Case>([
		[
			"which made it",
			"function use(x) { const add = (y) => x + y; return add(1) * add(2) }",
		],
		["where it is written", "function use(x) { return ((y) => x + y)(1) }"],
		[
			"through others that call it",
			`function use(x) {
	const add = (y) => x + y
	const twice = (y) => add(y) + add(y)
	return twice(1)
}`,
		],
	])("%s, which makes no function any more", (_, source) => {
		expect(calls(source)).toEqual([]);
		expect(closures(source)).toEqual([]);
	});

	test.each<Case>([
		[
			"a private method",
			`class Meter {
	#length = 1
	#read() { return this.#length }
	use() { return this.#read() + 1 }
}`,
		],
		[
			"a function that a method captures like its own caller does",
			`const make = (rate) => {
	const scaled = (value) => value * rate
	return function use(value) { return scaled(value) + 1 }
}`,
		],
	])("%s", (_, source) => {
		expect(calls(source)).toEqual([]);
	});

	test("once, however large it is, when nothing else uses it", () => {
		const work = Array.from({ length: 40 }, (_, at) => `x.field${at} = y;`).join(" ");
		const once = `function use(x) { const fill = (y) => { ${work} }; fill(1); return x }`;
		const twice = once.replace("fill(1);", "fill(1); fill(2);");
		expect(calls(once)).toEqual([]);
		expect(calls(twice)).toEqual([true, true]);
	});

	test("where a loop repeats the call, also when it is larger than elsewhere", () => {
		const stores = Array.from(
			{ length: LIMITS.standard.placed },
			(_, at) => `x.to${at} = y`,
		);
		const helper = `const put = (y) => { ${stores.join("; ")} }`;
		expect(calls(`function use(x) { ${helper}; put(1); put(2) }`)).toEqual([true, true]);
		expect(
			calls(`function use(x) { ${helper}; for (const y of x) put(y); put(1) }`).filter(
				Boolean,
			),
		).toEqual([true]);
	});
});

describe("a call that stays needs no check of which function it loads", () => {
	test.each<Case>([
		[
			"of a function that calls itself",
			"function use(n) { const sum = (at) => at > 0 ? at + sum(at - 1) : 0; return sum(n) }",
		],
		[
			"of one with an activation of its own",
			"function use(x) { const count = function () { return arguments[x] }; return count(1, 2) }",
		],
		[
			"of two that call each other",
			`function use(n) {
	const even = (at) => at === 0 || !odd(at - 1)
	const odd = (at) => at !== 0 && !even(at - 1)
	return even(n)
}`,
		],
	])("%s", (_, source) => {
		expect(calls(source)).toContain(true);
	});

	test("unless the variable can hold another function", () => {
		const source = `function use(x) {
	let read = () => x
	const change = (next) => { read = next }
	x(change)
	return read()
}`;
		expect(calls(source)).not.toContain(true);
	});
});
