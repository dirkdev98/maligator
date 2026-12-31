import { describe, expect, test } from "vitest";
import { isGuardedCall, Op } from "../../src/compiler/ir.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { planUse as planUseOf } from "./program.ts";

/**
 * Owner: F, representations across known calls. A function whose callers in its module
 * pass Numbers gets a private entry that takes them unboxed; every other caller keeps
 * the public one. Each case reads the linked plan of `use` and of the entries it calls.
 */

/** The helpers here are small enough to copy, and the subject is the call that is left. */
const planUse = (files: Parameters<typeof planUseOf>[0]) =>
	planUseOf(files, { keepCalls: true });

type Case = readonly [name: string, source: string];

const NUMBER = Type.number;

/** What each known call of `use` passes unboxed, by position, and whether its result is. */
function conventions(source: string, caller = "use") {
	const use = planUse({ "main.js": source });
	const { ir, callees } = caller === "use" ? use : use.planOf(use.symbolOf(caller));
	const { planOf } = use;
	return [...ir.op].flatMap((op, index) => {
		if (op !== Op.Call && !isGuardedCall(op)) return [];
		const callee = ir.callees[ir.a[index]!]!;
		const entry = callee.kind === "symbol" ? callee.entry : undefined;
		if (entry === undefined) return ["boxed"];
		// Both sides act on one description, and the public function is still there.
		expect(planOf(entry.symbol).ir.signature).toEqual(entry.signature);
		if (callee.kind === "symbol" && callee.fields === undefined)
			expect(planOf(callees[ir.a[index]!]!).ir.signature).toBeUndefined();
		const numbers = entry.signature.parameters.flatMap((kinds, at) =>
			kinds === NUMBER ? [at] : [],
		);
		return [
			`${numbers.join("+")} -> ${entry.signature.returns === NUMBER ? "number" : "boxed"}`,
		];
	});
}

/** Enough callers for a body of some size to be worth a second entry. */
const often = (call: string) =>
	["use", "second", "third", "fourth"]
		.map((name) => `export function ${name}(n, text) { return ${call} - 1 }`)
		.join("\n");

const advance = "function advance(offset, width) { return offset + width }\n";
const limit = `function limit(value, most) {
	if (value > most) return most
	return value * 2
}\n`;

describe("a call that passes Numbers to a function of its module boxes none of them", () => {
	test.each<Case>([
		["an offset", `${advance}export function use(n) { return advance(+n, 4) - 1 }`],
		[
			"an offset under other names",
			`function shift(p, q) { return p + q }
export function use(k) { const at = +k; return shift(at, at * 2) - 1 }`,
		],
		[
			"an offset, through a local",
			`${advance}export function use(n) { const step = advance; return step(+n, 4) - 1 }`,
		],
		[
			"an offset, by a method",
			`class Cursor { advance(offset, width) { return offset + width } }
const cursor = new Cursor()
export function use(n) { return cursor.advance(+n, 4) - 1 }`,
		],
		[
			"an offset, to a parameter with a default value",
			`function advance(offset, width = 1) { return offset + width }
export function use(n) { return advance(+n, 4) - 1 }`,
		],
		["a limit", `${limit}export function use(n) { return limit(+n, 9) - 1 }`],
		[
			"a limit as an arrow function under other names",
			`const cap = (a, b) => a > b ? b : a * 2
export function use(k) { return cap(k >>> 0, 9) - 1 }`,
		],
		[
			"a limit, by a method",
			`class Range { limit(value, most) { if (value > most) return most; return value * 2 } }
const range = new Range()
export function use(n) { return range.limit(+n, 9) - 1 }`,
		],
	])("%s", (_, source) => {
		expect(conventions(source)).toEqual(["0+1 -> number"]);
	});

	test("an argument of another kind stays boxed next to a Number", () => {
		expect(
			conventions(`function at(text, index) { return index * 2 > 9 ? text : null }
export function use(text, n) { return at(text, +n) }`),
		).toEqual(["1 -> boxed"]);
	});

	test("an entry passes on the Numbers it got, whichever function comes first", () => {
		const functions = [
			"function outer(value) { return inner(value * 2) - 1 }",
			"function inner(value) { return value * 3 }",
		];
		for (const source of [functions, functions.toReversed()]) {
			const { ir, planOf } = planUse({
				"main.js": `${source.join("\n")}
export function use(n) { return outer(+n) - 1 }`,
			});
			const entryOf = (callees: typeof ir.callees) =>
				callees.flatMap((callee) =>
					callee.kind === "symbol" && callee.entry !== undefined ? [callee.entry] : [],
				)[0]!;
			const inner = entryOf(planOf(entryOf(ir.callees).symbol).ir.callees);
			expect(inner.signature).toEqual({ parameters: [NUMBER], returns: NUMBER });
		}
	});

	test("a result is a Number that no argument has to be", () => {
		expect(
			conventions(`function size(text) { return +text.length }
export function use(text) { return size(text) - 1 }`),
		).toEqual([" -> number"]);
	});

	test("a caller that passes a string leaves the others their Numbers", () => {
		const source = (first: string) => `${advance}
export function use(n) { return advance(${first}, 4) }
export function other(n) { return advance(+n, 4) - 1 }`;
		expect(conventions(source("+n"))).toEqual(["0+1 -> number"]);
		const mixed = source("`a${n}`");
		expect(conventions(mixed)).toEqual(["boxed"]);
		expect(conventions(mixed, "other")).toEqual(["0+1 -> number"]);
	});

	test("a function whose callers read fields of its object gets one entry for both", () => {
		expect(
			conventions(`function place(n, width) { return { line: n * 2, column: n + width } }
export function use(n) { const { line, column } = place(+n, 4); return line + column }`),
		).toEqual(["0+1 -> number"]);
	});
});

describe("a call keeps the public entry", () => {
	test.each<Case>([
		[
			"for an argument of any kind",
			`${advance}export function use(n) { return advance(n, 4) }`,
		],
		["for a missing argument", `${advance}export function use(n) { return advance(+n) }`],
		[
			"of a function that reads `arguments`",
			`function advance(offset, width) { return offset + width + arguments.length }
export function use(n) { return advance(+n, 4) }`,
		],
		[
			"of a function with a rest parameter",
			`function advance(offset, ...widths) { return offset + 1 + widths.length }
export function use(n) { return advance(+n, 4) }`,
		],
		[
			"of an async function",
			`async function advance(offset, width) { return offset + width }
export function use(n) { return advance(+n, 4) }`,
		],
		[
			"of a generator",
			`function* advance(offset, width) { const area = offset * width; yield area - 1 }
${often("advance(+n, 4)")}`,
		],
		[
			"of a function that computes with no parameter",
			`function keep(offset, width) { return [offset, width] }
export function use(n) { return keep(+n, 4) }`,
		],
		[
			"of a large function with one such caller",
			`function advance(offset, width) {
	let sum = offset
	${Array.from({ length: 12 }, (_, i) => `sum = sum * ${i + 2} + width`).join("\n")}
	return sum
}
export function use(n) { return advance(+n, 4) }`,
		],
	])("%s", (_, source) => {
		expect(conventions(source)).toEqual(["boxed"]);
	});

	test("a path that returns another kind boxes the result and keeps the arguments", () => {
		expect(
			conventions(`function limit(value, most) { if (value > most) return "most"; return value * 2 }
export function use(n) { return limit(+n, 9) }`),
		).toEqual(["0+1 -> boxed"]);
	});

	describe("a function too large for one call gets an entry for what its loop converts", () => {
		test.each<Case>([
			[
				"a value that the loop goes on with",
				`function steps(start) {
	let value = start, count = 0
	while (value !== 1) { value = value % 2 === 0 ? value / 2 : value * 3 + 1; count++ }
	return count
}
export function use(n) { return steps(+n) - 1 }`,
			],
			[
				"a limit that it compares and adds up",
				`class Sums {
	upTo(limit) {
		let sum = 0
		for (let i = 0; i < limit; i += 2) { sum += limit - i; if (sum > limit * 9) sum -= limit }
		return sum
	}
}
const sums = new Sums()
export function use(n) { return sums.upTo(+n) - 1 }`,
			],
		])("%s", (_, source) => {
			expect(conventions(source)).toEqual(["0 -> number"]);
		});

		test.each<Case>([
			[
				"what comes before the loop",
				`function steps(start, go) {
	const value = start % 2 === 0 ? start / 2 : start * 3 + 1
	let count = value - 1
	while (go()) count++
	return count
}
export function use(n, go) { return steps(+n, go) - 1 }`,
			],
			[
				"values that no argument decides",
				`function steps(start, go) {
	let count = start - 1
	while (go()) count = count + go() * 2 - go() / 3 - go() * 4
	return count
}
export function use(n, go) { return steps(+n, go) - 1 }`,
			],
		])("but not for %s", (_, source) => {
			expect(conventions(source)).toEqual(["boxed"]);
		});
	});

	describe("following the variables that a loop passes around", () => {
		const turning = (count: number, before = "") => {
			const names = Array.from({ length: count }, (_, at) => `v${at}`);
			return `function turn(value, times) {
	${before}
	let ${names.map((name) => `${name} = value`).join(", ")}
	while (times-- > 0) { const first = v0; ${names.map((name, at) => `${name} = ${names[at + 1] ?? "first"}`).join("; ")} }
	return ${names.join(" + ")}
}
${often("turn(+n, 3)")}`;
		};
		const updating = (declaration: string, field: string) =>
			`${declaration}; ${[1, 2, 3, 4, 5, 6].map((at) => `if (times > ${at}) ${field} = ${at}`).join("; ")}; if (${field}) times = 2`;

		test("boxes the result once it takes too long", () => {
			expect(conventions(turning(2))).toEqual(["0+1 -> number"]);
			expect(conventions(turning(12))).toEqual([expect.stringMatching(/boxed$/)]);
		});

		test("shares what a function may spend with taking its records apart", () => {
			expect(conventions(turning(10, updating("let x = 0", "x")))).toEqual([
				"0+1 -> number",
			]);
			expect(conventions(turning(10, updating("const p = { x: 0 }", "p.x")))).toEqual([
				expect.stringMatching(/boxed$/),
			]);
		});
	});

	test("a path that returns an argument of another kind boxes the result", () => {
		expect(
			conventions(`function pick(value, text) { if (value > 3) return text; return value * 2 }
export function use(n, text) { return pick(+n, text) }`),
		).toEqual(["0 -> boxed"]);
	});

	test.each<Case>([
		[
			"another kind",
			`function walk(value, depth) { return depth < 1 ? value : walk("end", depth - 1) }
${often("walk(+n, 3)")}`,
		],
		[
			"another kind for a parameter that the result does not depend on",
			`function walk(value, depth, next) { return depth < 1 ? value : walk(value, next, 0) }
${often("walk(+n, 3, text)")}`,
		],
		[
			"no Number at all",
			`function walk(list) { return list.length < 1 ? 0 : walk(list.slice(1)) }
${often("walk(text)")}`,
		],
	])("a function that passes itself %s boxes the result", (_, source) => {
		expect(conventions(source)).toEqual([expect.stringMatching(/boxed$/)]);
	});
});
