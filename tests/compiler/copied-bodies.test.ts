import { describe, expect, test, vi } from "vitest";
import { observeAnalyses, OptionalRevisits } from "../../src/compiler/analysis.ts";
import { bodyRejection, chooseCopies, observeCopies } from "../../src/compiler/copies.ts";
import type { CopyDecision } from "../../src/compiler/copies.ts";
import { familySymbol } from "../../src/compiler/graph.ts";
import { Op, OP_NAMES } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { LIMITS, shareOf } from "../../src/compiler/limits.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { analyzeProgram, planUse, watched } from "./program.ts";

/**
 * Owner: G, inlining from the shared call analysis. A call of a resolved function gets a
 * copy of its body only when that is short, with what its arguments decide taken out.
 * Each case reads the linked plan of `use`.
 */

const {
	copy: longest,
	calling,
	callingSeldom,
	callingSeldomOnce,
	growth: share,
} = LIMITS.standard;

type Case = readonly [name: string, files: Readonly<Record<string, string>>];

const CALLS = new Set<number>([
	Op.Call,
	Op.CallValue,
	Op.CallMethod,
	Op.GuardedCallValue,
	Op.GuardedCallMethod,
]);

/** The operations of `use` that `counted` names, by name. */
function operations(
	files: Readonly<Record<string, string>>,
	counted: ReadonlyArray<number>,
): Array<string> {
	const { ir } = planUse(files);
	return [...ir.op].filter((op) => counted.includes(op)).map((op) => OP_NAMES[op]!);
}

function calls(files: Readonly<Record<string, string>>): Array<string> {
	return operations(files, [...CALLS]);
}

/** What became of the calls in a family of functions the compiler resolved, in order. */
function outcomes(source: string, family = "use"): Array<CopyDecision["outcome"]> {
	const decisions: Array<CopyDecision> = [];
	const bodies = new Map<string, CopyDecision["outcome"]>();
	const body = (symbol: string, reason: CopyDecision["outcome"]) =>
		bodies.set(symbol, reason);
	observeCopies({ call: () => {}, body });
	try {
		const { planOf } = planUse(main(source));
		observeCopies({ call: (decision) => decisions.push(decision) });
		planOf(familySymbol("main.js", "entry", family));
	} finally {
		observeCopies(undefined);
	}
	return decisions
		.toSorted((one, other) => one.position - other.position)
		.map(({ callee, outcome }) => outcome ?? bodies.get(callee) ?? "no gain");
}

const main = (source: string) => ({ "main.js": source });

/** The definition checks between a loaded method and its fallback call. */
function guardedMethod(ir: FamilyIr, copies: number): void {
	const calls = [...ir.op.keys()].filter((at) => CALLS.has(ir.op[at]!));
	expect(calls.map((at) => ir.op[at])).toEqual([Op.CallMethod]);
	const fallback = calls[0]!;
	const guards = [...ir.op.keys()].filter((at) => ir.op[at] === Op.IsCallee);
	expect(guards).toHaveLength(copies);
	expect(new Set(guards.map((at) => ir.a[at])).size).toBe(copies);
	for (const guard of guards) {
		expect(ir.b[guard]).toBe(ir.a[fallback]);
		const branch = ir.op.findIndex((op, at) => op === Op.Branch && ir.a[at] === guard);
		expect(branch).toBeGreaterThanOrEqual(0);
		let block = ir.c[branch]!;
		const seen = new Set<number>();
		while (!seen.has(block)) {
			seen.add(block);
			const start = ir.blockStart[block]!;
			const end = ir.blockStart[block + 1]!;
			if (start <= fallback && fallback < end) break;
			const last = end - 1;
			if (ir.op[last] === Op.Branch && guards.includes(ir.a[last]!)) block = ir.c[last]!;
			else if (ir.op[last] === Op.Jump) block = ir.a[last]!;
			else break;
		}
		expect(fallback).toBeGreaterThanOrEqual(ir.blockStart[block]!);
		expect(fallback).toBeLessThan(ir.blockStart[block + 1]!);
	}
}

/** The reads of as many fields as a copy has room for, and one more. */
const tooLong = (record: string) =>
	Array.from({ length: longest + 1 }, (_, at) => `${record}.f${at}`).join(", ");

/** The same for a body that can return without the calls that it makes. */
const tooLongToCall = (record: string) =>
	Array.from({ length: callingSeldomOnce + 1 }, (_, at) => `${record}.f${at}`).join(", ");

/** A constant field name lets this reader fit within the copy limit. */
const readField = `function readField(record, name) {
	${["start", "end", ...Array.from({ length: longest / 4 }, (_, at) => `f${at}`)]
		.map((name) => `if (name === "${name}") return record.${name}`)
		.join("\n\t")}
	return record.other[name]
}\n`;

describe("a call whose constant argument decides the branches of a small function reads the field itself", () => {
	const reads = new Set<number>([
		Op.GetNamed,
		Op.GetElement,
		Op.StrictEq,
		Op.Branch,
		...CALLS,
	]);

	test.each<readonly [...Case, field: string]>([
		[
			"directly",
			main(`${readField}export function use(record) { return readField(record, "end") }`),
			"end",
		],
		[
			"under other names",
			main(`function pick(p, q) {
	if (q === "a") return p.a
	if (q === "b") return p.b
	if (q === "c") return p.c
	return p.rest[q]
}
export function use(k) { return pick(k, "b") }`),
			"b",
		],
		[
			"through a local",
			main(`${readField}export function use(record) {
	const read = readField
	const name = "end"
	return read(record, name)
}`),
			"end",
		],
		[
			"from an imported helper",
			{
				"main.js": `import { readField } from "./fields.js"
export function use(record) { return readField(record, "end") }`,
				"fields.js": `export ${readField}`,
			},
			"end",
		],
	])("%s", (_, files, field) => {
		const { ir } = planUse(files);
		const left = [...ir.op.keys()].filter((at) => reads.has(ir.op[at]!));
		expect(left.map((at) => [ir.op[at], ir.names[ir.b[at]!]])).toEqual([
			[Op.GetNamed, field],
		]);
	});

	test("as a method, behind a test of the function it loaded", () => {
		const files = main(`class Reader {
	field(record, name) {
		if (name === "start") return record.start
		if (name === "end") return record.end
		if (name === "kind") return record.kind
		return record.other[name]
	}
}
const reader = new Reader()
export function use(record) { return reader.field(record, "end") }`);
		const { ir } = planUse(files);
		guardedMethod(ir, 1);
		expect(ir.op).not.toContain(Op.StrictEq);
	});

	test("when the argument that is left out decides them", () => {
		const files = main(`function step(at, by) {
	if (by === undefined) return at
	return (at * by + at / by - (at % by)) * (by - at) + by * by * by
}
export function use(at) { return step(at) }`);
		expect(operations(files, [Op.Mul, ...CALLS])).toEqual([]);
	});
});

/** Arithmetic that is short only for Numbers. */
const blended = (left: string, right: string) =>
	`${left} - ${right}${` * ${left} + ${right}`.repeat(longest / 3)}`;
const blend = `function blend(left, right) { return ${blended("left", "right")} }\n`;

/** A function that adds up what a call gives in each turn of a loop. */
const summing = (call: string, before = "") =>
	`export function use(a, b) { ${before} let sum = 0; for (let i = 0; i < 9; i++) sum += ${call}; return sum }`;

describe("a copy leaves out what its constant arguments settle", () => {
	const rotate =
		"const rotate = (word, count) => (word << count) | (word >>> (32 - count));\n";

	test.each<readonly [string, string, ReadonlyArray<string>]>([
		["the distance of a shift", "use(word) { return rotate(word, 7) }", []],
		[
			"but not of what varies",
			"use(word, count) { return rotate(word, count) }",
			["Sub"],
		],
	])("%s", (_, use, left) => {
		expect(operations(main(`${rotate}export function ${use}`), [Op.Sub])).toEqual(left);
	});
});

describe("a call in a loop that passes Numbers computes them itself", () => {
	test.each<Case>([
		["directly", main(`${blend}${summing("blend(+a, +b)")}`)],
		[
			"under other names",
			main(`function mixed(p, q) { return ${blended("p", "q")} }
${summing("mixed(a >>> 0, b >>> 0)")}`),
		],
		[
			"through locals",
			main(
				`${blend}${summing("from(left, left * 2)", "const from = blend; const left = +a;")}`,
			),
		],
		[
			"from an imported helper",
			{
				"main.js": `import { blend } from "./blend.js"
${summing("blend(+a, +b)")}`,
				"blend.js": `export ${blend}`,
			},
		],
	])("%s", (_, files) => {
		expect(calls(files)).toEqual([]);
	});

	test("but not values of any kind, whose conversions it would repeat", () => {
		expect(calls(main(`${blend}${summing("blend(a, b)")}`))).toEqual(["Call"]);
	});

	test("but not outside of a loop, where the copy is longer than the call it saves", () => {
		const files = main(`${blend}export function use(a, b) { return blend(+a, +b) }`);
		expect(calls(files)).toEqual(["Call"]);
	});
});

describe("a constructor that converts what it gets is copied for Numbers", () => {
	const pair = `class Pair { constructor(low, high, flag) { this.low = low | 0; this.high = high | 0; this.flag = !!flag } }
export function use(a, b) { return `;

	test("where a bitwise operator makes the values", () => {
		const source = `${pair}new Pair(a.low ^ b.low, a.high ^ b.high, a.flag) }`;
		expect(outcomes(source)).toEqual(["copied"]);
	});

	test("but not where nothing says what they are", () => {
		const source = `${pair}new Pair(a.low, b.high, a.flag) }`;
		expect(outcomes(source)).not.toContain("copied");
	});
});

describe("a body that reads what its function captured", () => {
	/** A private name is captured where the class can be made again. */
	const made = (name: string, held: number) =>
		`const ${name} = (() => class { #held = ${held}; read() { return this.#held } })()\n`;
	const box = made("Box", 1);

	test("is copied behind the test of the function it reads that from", () => {
		const { ir } = planUse(
			main(`${box}const box = new Box()\nexport function use() { return box.read() }`),
		);
		guardedMethod(ir, 1);
		expect(ir.op).toContain(Op.ClosureRead);
	});

	test("is copied for each of the functions that a method can be", () => {
		const { ir } = planUse(
			main(
				`${box}${made("Cup", 2)}export function use(held) { let sum = 0; for (const each of held) sum += each.read(); return sum }`,
			),
		);
		guardedMethod(ir, 2);
	});

	test("reads a private field again after a copy of another function stored it", () => {
		const { ir } = planUse({
			"main.js": `import { BASE } from "./base.js"
export const make = () => class {
	#held = 1
	swapper() {
		const get = () => this.#held
		const set = (held) => { this.#held = held }
		const use = (held) => { const before = get(); set(held); return [before, get(), BASE] }
		return use
	}
}`,
			"base.js": "export const BASE = 100",
		});
		const reads = ir.op.filter(
			(op, at) => op === Op.Runtime && ir.a[at] === runtime("loadPrivate"),
		);
		expect(reads).toHaveLength(2);
	});
});

describe("a body that reads constants", () => {
	const files = (use: string) => ({
		"main.js": `import { below, blend } from "./lib.js"
const LIMIT = 1
export function use(a, b) { ${use} }`,
		"lib.js": `import { LIMIT, Weight } from "./values.js"
export function below(x) { return x < LIMIT }
export function blend(a, b) { return a * Weight.left + b * Weight.right - a * b * Weight.both }`,
		"values.js": `export const LIMIT = 10
export const Weight = { left: 2, right: 3, both: 4 }`,
	});

	test("is copied with the values of its own module", () => {
		const { ir } = planUse(files("return below(a) ? LIMIT : 0"));
		expect([...ir.op].filter((op) => CALLS.has(op))).toEqual([]);
		expect(ir.constants).toContain(10);
	});

	test("stays a call outside a loop when it converts more than that is worth", () => {
		expect(calls(files("return blend(a, b)"))).toEqual(["Call"]);
		expect(
			calls(
				files("let sum = 0; for (let i = 0; i < 9; i++) sum += blend(a, b); return sum"),
			),
		).toEqual([]);
	});
});

describe("a body that calls others on some of its paths is copied for the rest", () => {
	const register = `function fail(value) { throw new RangeError("register " + value) }
function register(value) {
	if ((value & 31) !== value) fail(value)
	return value
}\n`;

	test("next to one call, which all the other paths make", () => {
		const { ir } = planUse(
			main(`function find(key, known) {
	if (key === known.first) return 1
	return known.get(key)
}
function pick(key, first, known) {
	if (key === undefined) return find(first, known)
	if (key === first) return 0
	return find(key, known)
}
export function use(key, first, known) { return pick(key, first, known) }`),
		);
		expect([...ir.op].filter((op) => CALLS.has(op))).toEqual([Op.Call]);
		expect([...ir.op].filter((op) => op === Op.StrictEq)).toHaveLength(2);
	});

	test.each([
		["a method", Op.GuardedCallMethod, "known.find(key)"],
		["a function that another one captured", Op.GuardedCallValue, "pick(key)"],
	])("next to a call that still knows %s", (_, op, call) => {
		const { ir } = planUse(
			main(`class Known {
	find(key) {
		if (key === undefined) return 0
		return key.of(this)
	}
}
export function make(first) {
	const known = new Known()
	function pick(key) {
		if (key === first) return 1
		return [key.of(known), ${tooLong("key")}]
	}
	pick(known)
	return function use(key) { return ${call} }
}`),
		);
		expect([...ir.op].filter((op) => CALLS.has(op))).toEqual([op]);
	});

	test("which tests codes, without the characters it makes for a pattern", () => {
		const { ir } = planUse(
			main(`export function use(text) {
	const isWord = (code) => {
		if (code < 48) return code === 36
		if (code < 58) return true
		if (code < 97) return code === 95
		if (code < 123) return true
		return code > 170 && /\\p{L}/u.test(String.fromCharCode(code))
	}
	let end = 0
	while (isWord(text.charCodeAt(end))) end++
	return isWord(text.charCodeAt(end + 1)) ? end : -1
}`),
		);
		expect([...ir.op].filter((op) => op === Op.BuiltinCall)).toEqual([]);
		expect([...ir.op].filter((op) => op === Op.Lt).length).toBeGreaterThan(0);
	});

	test("but not when only a symbol or a bigint takes those paths", () => {
		const source = (type: string) => `function other(value) { return [value, other] }
function test(value) { return typeof value === "${type}" || other(${tooLongToCall("value")}) }
export function use(value) { return test(value) }`;
		expect(outcomes(source("string"))).toEqual(["copied"]);
		expect(outcomes(source("symbol"))).toEqual(["call"]);
		expect(outcomes(source("bigint"))).toEqual(["call"]);
	});

	test("which tests for Numbers before it computes with what can be anything", () => {
		const tests = (argument: string) =>
			operations(
				main(`${register}export function use(value) { return register(${argument}) }`),
				[Op.TypeofIs, Op.BitAnd],
			);
		expect(tests("value")).toEqual(["TypeofIs", "BitAnd"]);
		expect(tests("+value")).toEqual(["BitAnd"]);
	});

	test.each(["value == null", "undefined == value", "value != null"])(
		"also behind `%s`, which converts nothing",
		(comparison) => {
			expect(
				outcomes(`function other(value) { return [value, other] }
function isOther(value) { return ${comparison} && other(value) }
export function use(value) { return isOther(value) }`),
			).toEqual(["copied"]);
		},
	);

	test.each([
		["a getter may run", "record.size"],
		["a proxy may be asked", '"size" in record'],
		["an object may be converted", "`${record}`"],
	])("but not when %s before such a path", (_, read) => {
		expect(
			outcomes(`function other(record, found) { return [record, found, other] }
function sizeOf(record) {
	const found = ${read}
	if (found === 0) return "empty"
	return other(record, found, ${tooLongToCall("record")})
}
export function use(record) { return sizeOf(record) }`),
		).toEqual(["call"]);
	});

	test("but not for a record that the call needs as an object", () => {
		const source = (
			argument: string,
		) => `function other(record) { return record.of(other) }
function sizeOf(record, size) {
	if (size === 0) return "empty"
	return other(record)
}
export function use(size) { return sizeOf(${argument}, size) }`;
		expect(outcomes(source("size"))).toEqual(["copied"]);
		expect(outcomes(source("{ size }"))).toEqual(["no gain"]);
	});
});

describe("a body that makes calls is copied with what those call", () => {
	test("so none of its calls is left", () => {
		expect(
			calls(
				main(`const end = (record) => record.end
const size = (record) => end(record.range)
export function use(record) { return size(record) }`),
			),
		).toEqual([]);
	});

	test("also when those are methods, each behind a test of the function it loaded", () => {
		const { ir } = planUse(
			main(`class Reader {
	look() { return this.text[this.at] }
	advance() { const found = this.look(); this.at = 1; return found }
}
export function use(reader) { return reader.advance() }
export const make = () => new Reader()`),
		);
		const guards = [...ir.op.keys()].filter((at) => ir.op[at] === Op.IsCallee);
		const callees = guards.map((at) => ir.callees[ir.a[at]!]!);
		expect(new Set(callees.map((callee) => JSON.stringify(callee))).size).toBe(2);
	});

	test("and with the values of the module that it is from", () => {
		expect(
			calls({
				"main.js": `import { sizeOf } from "./sizes.js"
const step = 7
export function use(record) { return sizeOf(record) + step }`,
				"sizes.js": `const step = 3
const stepped = (value) => value + step
export function sizeOf(record) { return stepped(record.size) }`,
			}),
		).toEqual([]);
	});

	test("until functions that call each other come round", () => {
		expect(
			calls(
				main(`const even = (value) => value === 0 || odd(value - 1)
const odd = (value) => value !== 0 && even(value - 1)
export function use(value) { return even(value) }`),
			),
		).not.toEqual([]);
	});

	/** A call of a body that reads that many fields for a call of its own, after `first`. */
	const longCall = (fields: number, call: string, first = "") => `
function other(value) { return [value, other] }
function long(record) { ${first}
	return other([${Array.from({ length: fields }, (_, at) => `record.f${at}`).join(", ")}])
}
export function use(record) { ${call} }`;
	const ONCE = "return long(record)";
	const REPEATED = "for (let at = 0; at < 9; at++) record.push(long(record))";
	const RETURNS_FIRST = "if (record.done) return 0";

	test("also when it is longer, where a loop repeats a call that can return without them", () => {
		const fields = callingSeldomOnce + 1;
		expect(outcomes(longCall(fields, REPEATED, RETURNS_FIRST))).not.toContain("call");
		expect(outcomes(longCall(fields, ONCE, RETURNS_FIRST))).toEqual(["call"]);
	});

	test.each([
		["always makes them", longCall(calling + 1, REPEATED)],
		["can return without them", longCall(callingSeldom + 1, REPEATED, RETURNS_FIRST)],
	])("but not when it is too long for one that %s", (_, source) => {
		expect(outcomes(source)).toEqual(["call"]);
	});
});

test("no call on the way to a throw gets a copy", () => {
	const source = `const end = (record) => record.end
export function use(record) { if (end(record) > 1) throw end(record); return 0 }`;
	expect(outcomes(source)).toEqual(["copied", "no gain"]);
});

describe("a record a small function makes for its caller is never made", () => {
	test("where only one of its fields is read", () => {
		const files = main(`function place(line, column) { return { line, column } }
export function use(a, b) { return place(a, b).column }`);
		expect(operations(files, [Op.Object, Op.GetNamed, ...CALLS])).toEqual([]);
	});
});

describe("a record that only copied bodies use is never made", () => {
	const RECORDS: ReadonlyArray<number> = [Op.Object, Op.GetNamed, Op.SetNamed];
	const width = "function width(p) { return p.end - p.start }\n";

	test.each<readonly [string, string]>([
		["read", `${width}export function use(a, b) { return width({ start: a, end: b }) }`],
		[
			"destructured",
			`function width({ start, end }) { return end - start }
export function use(a, b) { return width({ start: a, end: b }) }`,
		],
		[
			"written on one path",
			`function update(p, enabled, y) { if (enabled) p.x = y }
export function use(x, enabled, y) { const p = { x }; update(p, enabled, y); return p.x }`,
		],
		[
			"written in a loop of the caller",
			`function bump(p) { p.n = p.n + 1 }
export function use(a, go) { const p = { n: a | 0 }; while (go(p.n)) bump(p); return p.n }`,
		],
		[
			"made by one body and read by the next",
			`${width}function span(start, end) { return { start, end } }
export function use(a, b) { return width(span(a, b)) }`,
		],
		[
			"one of two",
			`${width}export function use(flag, a, b) { return width(flag ? { start: a, end: b } : { start: b, end: a }) }`,
		],
		[
			"read under two names",
			`function apart(p, q) { return p.x - q.y }
export function use(x, y) { const p = { x, y }; return apart(p, p) }`,
		],
		[
			"with an array in a field that nothing reads",
			`${width}export function use(a, b) { return width({ start: a, end: b, all: [a, b] }) }`,
		],
	])("%s", (_, source) => {
		expect(operations(main(source), [...RECORDS, Op.Array, Op.Call])).toEqual([]);
	});

	test("read by a sloppy body, which converts its receiver first", () => {
		const source = `function keep(p) { this.last = p.end; return p.end }
exports.use = function use(a, list) {
	for (const each of list) each();
	return keep({ start: a, end: 1 }) + keep({ start: a, end: 2 })
}`;
		const { ir } = planUse({ "main.cjs": source });
		expect([...ir.op].filter((op) => op === Op.Object || op === Op.GetNamed)).toEqual([]);
	});

	test.each<readonly [string, string]>([
		[
			"that keep it",
			`let last; function width(p) { last = p; return p.end }
export function use(a, b) { return [width({ start: a, end: b }), last] }`,
		],
		[
			"that hand it on",
			`function tell(p, log) { log(p); return p.end }
export function use(a, log) { return tell({ end: a }, log) }`,
		],
		[
			"that return it",
			`function set(p, x) { p.x = x; return p }
export function use(x) { return set({ x: 0 }, x).x }`,
		],
		[
			"that write it under one name and read it under another",
			`function move(p, q) { p.x = 1; return q.x }
export function use(x) { const p = { x }; return move(p, p) }`,
		],
		[
			"that read a field every object inherits",
			`function label(p) { return p.toString }
export function use(a) { return label({ end: a }) }`,
		],
		[
			"that write to its prototype",
			`function update(p, enabled, y) { if (enabled) p.__proto__ = y }
export function use(enabled, y) { const p = { z: 1 }; update(p, enabled, y); return p.x }`,
		],
	])("but by bodies %s", (_, source) => {
		expect(operations(main(source), [Op.Object])).toEqual(["Object"]);
	});

	/** The operations of `use`, and what its analyses looked at on the way to them. */
	function planned(source: string) {
		let visits = 0;
		observeAnalyses(({ questions }) => {
			for (const question of Object.values(questions)) visits += question.visits;
		});
		try {
			const { ir } = planUse(main(source));
			return { operations: [...ir.op], visits };
		} finally {
			observeAnalyses(undefined);
		}
	}

	/** Constants need the uses of every value where they go through a loop, record or not. */
	const usesAsked = "for (let at = 0; at < 2; at++) start += at;";

	test.each<readonly [string, source: string, scalar: string]>([
		[
			"copied",
			`${width}export function use(start, end) { UNRELATED return width({ start, end }) }`,
			"export function use(start, end) { UNRELATED return end - start }",
		],
		[
			"handed on where nothing runs",
			`export function use(start, end, log) { ${usesAsked} UNRELATED const p = { start }; p.start = end; if (false) log(p); return p.start }`,
			`export function use(start, end, log) { ${usesAsked} UNRELATED if (false) log(end); return end }`,
		],
	])(
		"a record that is %s costs the same work however long its function is",
		(_, source, scalar) => {
			const [short, long] = [32, 128].map((count) => {
				const [record, fields] = [source, scalar].map((text) =>
					planned(text.replace("UNRELATED", "start = (start + 13) | 0; ".repeat(count))),
				);
				expect(record!.operations.filter((op) => RECORDS.includes(op))).toEqual([]);
				return record!.visits - fields!.visits;
			});
			expect(long).toBe(short);
		},
	);
});

test.each<readonly [string, string]>([
	[
		"reads what may not be there",
		`function end(record) { return record.end }
export function use(record) { try { return end(record) } catch { return 0 } }`,
	],
	[
		"throws a value of its own",
		`function known(value) { if (value === null) throw value; return value }
export function use(value) { try { return known(value) } catch (error) { return error } }`,
	],
	[
		"is called for each element",
		`function end(record) { return record.end }
export function use(list) { let sum = 0; for (const each of list) sum += end(each); return sum }`,
	],
])("a body that %s is copied to where a handler catches", (_, source) => {
	expect(outcomes(source)).toEqual(["copied"]);
	expect(calls(main(source))).toEqual([]);
});

describe("a `new` of a constructor that is too long to copy", () => {
	const constructions = (constructor: string) =>
		operations(
			main(`${constructor}
export function use(value) { return new Made(value) }`),
			[Op.IsCallee, Op.GuardedCallMethod],
		);
	const long = `this.all = [${tooLong("value")}]`;

	test.each<readonly [string, string]>([
		["a class", `class Made { constructor(value) { ${long} } }`],
		["a function", `function Made(value) { ${long} }`],
	])("calls %s with an object of its own", (_, source) => {
		expect(constructions(source)).toEqual(["IsCallee", "GuardedCallMethod"]);
	});

	test.each<readonly [string, string]>([
		["returns an object", `function Made(value) { ${long}; return value }`],
		[
			"has a parent",
			`class Parent {}
class Made extends Parent { constructor(value) { super(); ${long} } }`,
		],
	])("leaves it to the runtime when the constructor %s", (_, source) => {
		expect(constructions(source)).toEqual([]);
	});
});

describe("a call stays a call, for one reason", () => {
	test.each<readonly [string, string, CopyDecision["outcome"]]>([
		[
			"an argument that is not constant",
			`${readField}export function use(record, name) { return readField(record, name) }`,
			"no gain",
		],
		[
			"a body that is too long after its branches are gone",
			`function all(record, name) {
	if (name === "none") return 0
	return [${tooLong("record")}]
}
export function use(list) { for (let i = 0; i < 9; i++) list.push(all(list, "all")) }`,
			"size",
		],
	])("%s", (_, source, reason) => {
		expect(calls(main(source))).not.toEqual([]);
		expect(outcomes(source)).toEqual([reason]);
	});

	test("a function that a builtin calls too is copied to the calls its caller makes", () => {
		const source = `const add = (sum, item) => sum + item
export function use(list, of) { return add(+list.length, +list.reduceRight(add, 0)) + of(add) }`;
		expect(outcomes(source)).toEqual(["copied", "builtin"]);
	});

	test("a module body copies only into its loops", () => {
		const source = `const end = (record) => record.end
const first = end({ end: 1 })
let last = 0
for (let i = 0; i < 2; i++) last += end({ end: i })
export function use() { return [first, last] }`;
		expect(outcomes(source, "<module>")).toEqual(["no gain", "copied"]);
	});

	test("a private entry copies what its public function copies, for one position table", () => {
		const { ir, planOf, symbolOf } = planUse(
			main(`function read(record) { return record.value }
function scale(value, record) {
	return value > 9 ? scale(value / 3, record) : value * 2 - read(record)
}
export function use(value, record) { return scale(+value, record) + 1 }`),
		);
		const entries = ir.callees.flatMap((callee) =>
			callee.kind === "symbol" && callee.entry !== undefined ? [callee.entry.symbol] : [],
		);
		expect(entries).not.toEqual([]);
		const { positions } = planOf(symbolOf("scale"));
		expect(positions.copied).not.toBeUndefined();
		for (const entry of entries) expect(planOf(entry).positions).toEqual(positions);
	});

	test.each<readonly [string, string, ReturnType<typeof bodyRejection>]>([
		[
			"recursion",
			"function use(n) { return n === 0 ? 0 : use(n - 1) }\nexport { use }",
			"recursion",
		],
		[
			"a call in the body",
			"function other() {}\nexport function use() { other() }",
			"call",
		],
		[
			"state that a closure captures",
			"export function use(count) { return () => count++ }",
			"captures",
		],
		[
			"an argument vector that it hands out",
			"export function use() { return arguments }",
			"arguments",
		],
		["`new.target`", "export function use() { return new.target }", "arguments"],
		[
			"a handler",
			"export function use(f) { try { return f.x } catch { return 0 } }",
			"handler",
		],
		["a generator", "export function* use() { yield 1 }", "suspension"],
	])("%s keeps a body from being offered", (_, source, reason) => {
		const module = analyzeProgram(new Map(Object.entries(main(source))), "main.js");
		expect(bodyRejection(module.get("main.js")!.family("use"))).toBe(reason);
	});
});

describe("the inputs of a caller hold a body only when one of its calls can take it", () => {
	const reads = (...names: ReadonlyArray<string>) =>
		main(`${readField}export function use(record, name) {
	return [${names.map((name) => `readField(record, ${name})`).join(", ")}]
}`);
	const bodies = (files: Readonly<Record<string, string>>) =>
		(planUse(files).inputs.targets ?? [])
			.flatMap(({ targets }) => targets)
			.filter(({ copy }) => copy !== undefined).length;

	test("so not when no argument decides a branch", () => {
		expect(bodies(reads("name", "name"))).toBe(0);
	});

	test("but for one constant among them, or a body that any call can take", () => {
		expect(bodies(reads("name", '"end"'))).toBe(1);
		expect(
			bodies(
				main(`function read(record, name) { return record[name] }
export function use(record, name) { return read(record, name) }`),
			),
		).toBe(1);
	});

	test("nor outside of a loop one that is only short enough for a call in a loop", () => {
		const once = `export function use(a, b) { return blend(+a, +b) }`;
		expect(bodies(main(`${blend}${once}`))).toBe(0);
		expect(bodies(main(`${blend}${summing("blend(+a, +b)")}`))).toBe(1);
	});
});

describe("a body that only reads its `arguments` is copied with what the call passes", () => {
	/** What makes the object that holds the arguments, and what asks it for one. */
	const vectors = [Op.Rest, Op.GetElement, ...CALLS];
	test.each<readonly [string, string]>([
		[
			"for how many there are and which",
			`function edges(value) {
	const second = arguments.length > 1 ? arguments[1] : 13
	const fourth = arguments.length > 3 ? arguments[3] : 19
	return value * second - fourth
}
export function use(n) {
	let sum = 0
	while (n-- > 0) sum += edges(n, 5, 6)
	return sum
}`,
		],
		[
			"for a method, with none of them",
			`class Counter { count() { return arguments.length === 0 ? this.none : arguments[0] } }
const counter = new Counter()
counter.none = 1
export function use() { return counter.count() }`,
		],
	])("%s", (_, source) => {
		const { ir } = planUse(main(source));
		const made = [...ir.op].filter((op) => vectors.includes(op));
		expect(outcomes(source)).toEqual(["copied"]);
		// Behind a guard, the call itself is still there for another function.
		expect(made.filter((op) => op !== Op.CallMethod)).toEqual([]);
	});

	test("per number of arguments, when one caller passes several", () => {
		const { ir } = planUse(
			main(`function count() { return arguments.length }
export function use() { return [count(), count(1), count(1, 2)] }`),
		);
		const [array] = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Array);
		const counts = ir.operands.subarray(ir.b[array!], ir.b[array!]! + ir.c[array!]!);
		expect([...counts].map((value) => ir.constants[ir.a[value]!])).toEqual([0, 1, 2]);
	});

	test.each<readonly [string, string]>([
		[
			"it reads one that isn't passed, which a prototype can hold",
			"function third() { return arguments[2] }\nexport function use(n) { return third(n, n) }",
		],
		[
			"it picks one at run time",
			"function pick(at) { return arguments[at] }\nexport function use(n) { return pick(n, 1) }",
		],
		[
			"it writes to one",
			"function set(value) { arguments[0] = 1; return arguments[0] }\nexport function use(n) { return set(n) }",
		],
	])("but not when %s", (_, source) => {
		expect(outcomes(source)).toEqual(["arguments"]);
	});
});

test("fixed reads of a rest array use the call's arguments without making the array", () => {
	const files = main(`function total(first, ...others) {
	return first + others[0] + others[1] + others.length
}
export function use(a, b, c) { return total(+a, +b, +c) }`);
	expect(
		operations(files, [Op.Rest, Op.Array, Op.GetNamed, Op.GetElement, ...CALLS]),
	).toEqual([]);
});

describe("a method that several classes have is copied for each of them", () => {
	const classes = (count: number, body = "return order.net + ") =>
		Array.from(
			{ length: count },
			(_, at) => `class Rule${at} { price(order) { ${body}${at} } }`,
		).join("\n");
	const looping = (argument: string) => `
export function use(rules, n) {
	let sum = 0
	for (let i = 0; i < n; i++) sum += rules[i].price(${argument})
	return sum
}
export const rules = () => [new Rule0(), new Rule1()]`;
	const tests = (source: string) => operations(main(source), [Op.IsCallee, ...CALLS]);

	test.each<readonly [string, string]>([
		["written as classes", classes(3)],
		[
			"written as functions",
			`function Rule0() {}
Rule0.prototype.price = function (order) { return order.net }
function Rule1() {}
Rule1.prototype.price = (order) => order.net * 2
class Rule2 extends Rule1 { price(order) { return order.net - 2 } }`,
		],
	])("%s, so that only another function gets the object of the call", (_, rules) => {
		const source = rules + looping("{ net: i }");
		const { ir } = planUse(main(source));
		guardedMethod(ir, 3);
		const objects = [...ir.op.keys()].filter((index) => ir.op[index] === Op.Object);
		expect(objects).toHaveLength(1);
		const reads = [...ir.op.keys()].filter(
			(index) => ir.op[index] === Op.GetNamed && ir.names[ir.b[index]!] === "net",
		);
		expect(reads).toEqual([]);
	});

	test("in all its calls that the share of the caller has room for", () => {
		const calls = Array.from(
			{ length: share.looping / 8 },
			() => "rules[i].price({ net: i })",
		).join(" + ");
		const source = `${classes(2)}
export function use(rules, n) {
	let sum = 0
	for (let i = 0; i < n; i++) sum += ${calls}
	return sum
}
export const rules = () => [new Rule0(), new Rule1()]`;
		expect(new Set(outcomes(source))).toEqual(new Set(["copied", "budget"]));
	});

	test("in a loop also for a call that passes no object of its own", () => {
		guardedMethod(planUse(main(classes(2) + looping("n"))).ir, 2);
	});

	test("in a loop also where what is known of the object leads to no function", () => {
		const source = `${classes(2)}
const rules = [new Rule0(), new Rule1()]
const rule = rules[Number(process.argv[2])]
export function use(n) {
	let sum = 0
	for (let i = 0; i < n; i++) sum += rule.price(n)
	return sum
}`;
		guardedMethod(planUse(main(source)).ir, 2);
	});

	test("also when they all have a parameter that the call leaves out", () => {
		const rules = Array.from(
			{ length: 2 },
			(_, at) => `class Rule${at} { price(order, by) { return [order.net, by] } }`,
		);
		const source = rules.join("\n") + looping("{ net: i }");
		guardedMethod(planUse(main(source)).ir, 2);
	});

	test.each<readonly [string, string]>([
		[
			"one that is too long, which the call that is left expects",
			`${classes(2)}
class Rule2 { price(order) { return [${tooLong("order")}] } }
${looping("{ net: i }")}`,
		],
		[
			"the same between two others",
			`class Rule3 { price(order) { return [${tooLong("order")}] } }
${classes(2)}
${looping("{ net: i }")}`,
		],
	])("but for %s", (_, source) => {
		expect(tests(source)).toEqual(["IsCallee", "IsCallee", "GuardedCallMethod"]);
	});

	test("but not when more classes have it than are worth a test", () => {
		expect(tests(classes(5) + looping("{ net: i }"))).toEqual(["CallMethod"]);
	});
});

describe("a caller grows by its share at most, all that a copy brings included", () => {
	/** More calls than the share of the small function around them pays for. */
	const names = Array.from({ length: share.least / 3 }, (_, at) => `from${at}`);
	const several = (call: (name: string) => string) => `[${names.map(call).join(", ")}]`;
	const shareOfSize = (operations: number) => shareOf(share, operations);
	/** A `Cell` is no growth: it has the test that each of its accesses leaves out. */
	const sizeOf = (ir: FamilyIr) => ir.op.filter((op) => op !== Op.Cell).length;
	test.each<readonly [string, string]>([
		[
			"calls of a function by its name",
			`function deep(record) { return record.a.b.c }
export function use(${names.join(", ")}) { return ${several((name) => `deep(${name})`)} }`,
		],
		[
			"methods, whose calls stay behind a test of the function",
			`const reader = { end(record) { return record.end } }
export function use(${names.join(", ")}) { return ${several((name) => `reader.end(${name})`)} }`,
		],
		[
			"branches, which join where the call was",
			`function first(record) { return record.a ? record.b : record.c }
export function use(${names.join(", ")}) { return ${several((name) => `first(${name})`)} }`,
		],
	])("%s", (_, source) => {
		const before = sizeOf(planUse(main(source), { keepCalls: true }).ir);
		const after = sizeOf(planUse(main(source)).ir);
		expect(after - before).toBeLessThanOrEqual(shareOfSize(before));
		expect(new Set(outcomes(source))).toEqual(new Set(["copied", "budget"]));
	});

	const elements = (count: number) =>
		Array.from({ length: count }, (_, at) => `text[${at % 2 ? "a" : "b"}]`).join(", ");
	test.each<readonly [string, string]>([
		[
			"a short body",
			`function marks(text, a, b, mark) { return mark ? [text[a] === mark, text[b] === mark, text[0] === mark] : false }`,
		],
		[
			"what a constant leaves of a longer one",
			`function marks(text, a, b, mark) {
	if (mark === "") return [text.a, text.b, text.c, text.d]
	return [text[a] === mark, text[b] === mark]
}`,
		],
	])(
		"%s that compares characters gets an operation more for each, whatever the size of its caller",
		(_, marks) => {
			const growth = Array.from({ length: 40 }, (_, at) => 5 * at).map((count) => {
				const files = main(`${marks}
export function use(text, a, b) { return [${elements(count)}, ${several(() => 'marks(text, a, b, "(")')}] }`);
				const before = sizeOf(planUse(files, { keepCalls: true }).ir);
				return (sizeOf(planUse(files).ir) - before) / shareOfSize(before);
			});
			expect(Math.max(...growth)).toBeGreaterThan(0);
			expect(Math.max(...growth)).toBeLessThanOrEqual(1);
		},
	);

	test("but not by a body that takes no more code than its call", () => {
		const shifted = (value: (name: string) => string) =>
			outcomes(`const shifted = (word, by) => (word << by) | (word >>> (32 - by))
export function use(${names.join(", ")}) { return ${several((name) => `shifted(${value(name)}, 7)`)} }`);
		expect(new Set(shifted((name) => `${name} | 0`))).toEqual(new Set(["copied"]));
		expect(new Set(shifted((name) => name))).toEqual(new Set(["copied", "budget"]));
	});

	test("what a loop repeats goes first, also when it is larger", () => {
		const source = `function deep(record) { return record.a.b.c }
function deeper(record) { return record.a.b.c.d }
export function use(list, ${names.join(", ")}) {
	const found = [${Array.from({ length: share.looping / share.least }, () => several((name) => `deep(${name})`)).join(", ")}]
	for (let i = 0; i < list.length; i++) found.push(deeper(list[i]))
	return found
}`;
		const decided = outcomes(source);
		expect(new Set(decided.slice(0, -1))).toEqual(new Set(["copied", "budget"]));
		expect(decided.at(-1)).toBe("copied");
	});

	test("and so does its code, with the paths that rarely run", () => {
		const read = (body: string) =>
			outcomes(`function read(list, at) { return ${body} }
export function use(${names.join(", ")}) { return ${several((name) => `read(${name}, 0)`)} }`);
		expect(new Set(read("list.at"))).toEqual(new Set(["copied"]));
		expect(new Set(read("list[at]"))).toEqual(new Set(["copied", "budget"]));
	});
});

describe("finding out what is left of a body takes a share of the caller's own size", () => {
	const reading = (...names: ReadonlyArray<string>) =>
		names.map((name) => `readField(record, "${name}")`).join(", ");
	const use = (body: string) => `${readField}export function use(record) { ${body} }`;

	const compares = `function pick(record, at) {
	${Array.from({ length: LIMITS.standard.copyOnce }, (_, at) => `if (at === ${at}) return record.p${at}`).join("\n\t")}
	return record
}\n`;

	test("so a small caller gives up on a value that is compared late", () => {
		const last = (count: number) =>
			outcomes(
				`${compares}export function use(record) { return pick(record, ${count - 1}) }`,
			);
		expect(last(3)).toEqual(["copied"]);
		expect(last(4)).toEqual(["work"]);
	});

	test("and a longer one doesn't", () => {
		const own = Array.from({ length: 48 }, (_, at) => `record.own${at}`).join(", ");
		expect(
			outcomes(
				`${compares}export function use(record) { return [${own}, pick(record, 3)] }`,
			),
		).toEqual(["copied"]);
	});

	test("which the records it takes apart itself use first", () => {
		const updated = (record: string, field: string) =>
			use(
				`let ${record}; if (record.one) ${field} = 1; if (record.two) ${field} = 2; return [${field}, ${reading("end")}]`,
			);
		expect(outcomes(updated("n = 0", "n"))).toEqual(["copied"]);
		expect(outcomes(updated("p = { n: 0 }", "p.n"))).toEqual(["work"]);
	});

	test("earlier calls first, and a question answered before is free", () => {
		expect(outcomes(use(`return [${reading("start", "start", "end")}]`))).toEqual([
			"copied",
			"copied",
			"work",
		]);
		expect(outcomes(use(`return [${reading("end", "start")}]`))).toEqual([
			"copied",
			"work",
		]);
	});

	test("so what is read of the bodies is bounded by that share", () => {
		const constants = Array.from({ length: longest / 8 }, (_, at) => `${at}.5`).join(
			", ",
		);
		const names = Array.from({ length: 20 }, (_, at) => `pick(record, "n${at}")`);
		const module = analyzeProgram(
			new Map(
				Object.entries(
					main(`function pick(record, name) {
	const list = [${constants}]
	if (name === "first") return record.first
	if (name === "second") return record.second
	if (name === "third") return record.third
	return [list, ${tooLong("record")}]
}
export function use(record) { return [${names.join(", ")}] }`),
				),
			),
			"main.js",
		).get("main.js")!;
		const { symbol, calls } = module.outline.families.find(
			({ name }) => name === "pick",
		)!;
		const looks = (revisits: number) => {
			let count = 0;
			const op = watched(calls!.copy!.op, () => count++);
			chooseCopies(
				module.family("use"),
				module.callSites("use"),
				[
					{
						request: 0,
						targets: [{ symbol, copy: { ...calls!.copy!, op } }],
						guarded: false,
					},
				],
				{
					isGuarded: () => false,
					calleeOf: String,
					callbacks: () => [],
					isCallback: false,
					largest: {
						once: longest,
						repeated: longest,
						convertingBytes: Infinity,
						partialBytes: { once: Infinity, repeated: Infinity },
						calling: {
							always: longest,
							filling: longest,
							seldom: { once: longest, repeated: longest },
						},
						running: 0,
						runningGrowth: 0,
					},
					growth: module.growth("use"),
				},
				new OptionalRevisits(revisits),
			);
			return count;
		};
		expect(looks(0)).toBe(0);
		for (const revisits of [1, 10, 100]) {
			expect(looks(revisits)).toBeGreaterThan(0);
			expect(looks(revisits), `with ${revisits} revisits`).toBeLessThan(10 * revisits);
		}
	});
});

test("copies that pass on each other's results are followed once each", () => {
	const inRow = (calls: number, argument: string) =>
		`function echo(value) { return value }
export function use(x, a, out) { ${`x = echo(${argument}); out.push(x); `.repeat(calls)}}`;
	/** How often planning that many calls in a row looks something up. */
	const lookups = (calls: number, argument: string) => {
		const source = main(inRow(calls, argument));
		const get = vi.spyOn(Map.prototype, "get");
		try {
			planUse(source);
			return get.mock.calls.length;
		} finally {
			get.mockRestore();
		}
	};
	expect(new Set(outcomes(inRow(400, "x")))).toEqual(new Set(["copied"]));
	expect(lookups(400, "x")).toBeLessThan(1.5 * lookups(400, "a"));
});
