import { describe, expect, test } from "vitest";
import { OptionalRevisits } from "../../src/compiler/analysis.ts";
import { describeCalls } from "../../src/compiler/calls.ts";
import { isGuardedCall, Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { analyzeProgram, planUse as planUseOf, watched } from "./program.ts";

/**
 * What a family asks of a value decides what has to exist. Each case reads the
 * linked plan of `use`, and those of the functions it calls, which every output lowers.
 */

/** The helpers here are small enough to copy, and the subject is the call that is left. */
const planUse = (files: Parameters<typeof planUseOf>[0]) =>
	planUseOf(files, { keepCalls: true });

type Case = readonly [name: string, source: string];

const makesObject = ({ op }: Pick<FamilyIr, "op">) => op.includes(Op.Object);

/** The plans `use` reaches with a direct call, itself first. */
function reached(source: string) {
	const plan = planUse({ "main.js": source });
	const { ir, callees } = plan;
	const called = [...ir.op].flatMap((op, index) =>
		op === Op.Call || isGuardedCall(op) ? [plan.planOf(callees[ir.a[index]!]!).ir] : [],
	);
	return { ...plan, called };
}

describe("a call whose result is only read for fields makes no object", () => {
	const place = "function place(n) { return { line: n | 0, column: n * 2 } }\n";

	test.each<Case>([
		["one field", `${place}export function use(n) { return place(n).line }`],
		[
			"both fields under other names, through a local",
			`const at = (offset) => ({ row: offset | 0, col: offset * 2 })
export function use(offset) { const found = at(offset); return found.row + found.col }`,
		],
		[
			"both fields of a pattern",
			`${place}export function use(n) { const { line, column } = place(n); return [line, column] }`,
		],
		[
			"a join of two calls",
			`${place}export function use(n) { const at = n > 1 ? place(n) : place(-n); return at.line + at.column }`,
		],
		[
			"a join of calls of two functions that define other fields too",
			`${place}function start(n) { return { offset: n, column: 0, line: 1 } }
export function use(n) { let at = start(n); if (n > 1) at = place(n); return at.column - at.line }`,
		],
		[
			"a function with a return on two paths",
			`function pick(n) { if (n > 1) return { size: n }; return { size: 0, rest: n } }
export function use(n) { return pick(n).size }`,
		],
		[
			"a function that joins its literals before it returns",
			`function pick(n) { let found; if (n > 1) found = { size: n, at: 1 }; else found = { at: 2, size: 0 }; return found }
export function use(n) { const { at, size } = pick(n); return at + size }`,
		],
		[
			"one field inside a handler",
			`${place}export function use(n) { try { return place(n).line } catch { return 0 } }`,
		],
	])("%s", (_, source) => {
		const { ir, called } = reached(source);
		expect(called.length).toBeGreaterThan(0);
		expect([ir, ...called].filter(makesObject)).toEqual([]);
	});

	test.each<Case>([
		[
			"a second use that keeps the object",
			`${place}const kept = []; export function use(n) { const at = place(n); kept.push(at); return at.line }`,
		],
		["a returned result", `${place}export function use(n) { return place(n) }`],
		["a computed key", `${place}export function use(n, key) { return place(n)[key] }`],
		[
			"a field the object does not define",
			`${place}export function use(n) { return place(n).toString }`,
		],
		[
			"a comparison of the object itself",
			`${place}export function use(n) { const at = place(n); return at === n ? 0 : at.line }`,
		],
		[
			"a join with a value that is no such call",
			`${place}export function use(n, other) { const at = n > 1 ? place(n) : other; return at.line }`,
		],
		[
			"a write between the call and the read",
			`${place}export function use(n) { const at = place(n); at.line = 3; return at.line }`,
		],
		[
			"a getter in the literal",
			`function place(n) { return { line: n | 0, get column() { return n } } }
export function use(n) { return place(n).line }`,
		],
		[
			"a prototype in the literal",
			`function place(n) { return { line: n | 0, __proto__: n } }
export function use(n) { return place(n).line }`,
		],
		[
			"an object the function keeps",
			`let last; function place(n) { const at = { line: n | 0 }; last = at; return at }
export function use(n) { return place(n).line }
export function read() { return last }`,
		],
		[
			"a path that returns something else",
			`function place(n) { if (n > 1) return { line: n | 0 }; return n }
export function use(n) { return place(n).line }`,
		],
	])("not with %s", (_, source) => {
		const { ir, called } = reached(source);
		expect([ir, ...called].some(makesObject)).toBe(true);
	});

	const each = (count: number, text: (at: number) => string) =>
		Array.from({ length: count }, (_, at) => text(at));

	test("callers that together ask for many fields share the public result", () => {
		const wide = (fields: number) => `function place(n) {
	return { ${each(fields, (at) => `p${at}: n + ${at}`).join(", ")} }
}
export function use(n) { return place(n).p0 }
${each(fields - 1, (at) => `export function other${at}(n) { return place(n).p${at + 1} }`).join("\n")}`;
		expect(reached(wide(6)).called.some(makesObject)).toBe(false);
		expect(reached(wide(40)).called.some(makesObject)).toBe(true);
	});

	test("a result is followed through a few joins, not through hundreds", () => {
		const joined = (joins: number) => `${place}export function use(n) {
	let at = place(n)
	${each(joins, (at) => `if (n === ${at}) at = place(${at})`).join("\n")}
	return at.line
}`;
		expect(reached(joined(6)).called.some(makesObject)).toBe(false);
		expect(reached(joined(400)).called.some(makesObject)).toBe(true);
	});

	const CASES = 12;
	/** `each` case of a switch, with `work` calls that make the function longer. */
	const cases = (work: number, each: (at: number) => string) =>
		Array.from(
			{ length: CASES },
			(_, at) => `case ${at}: ${"go(); ".repeat(work)} ${each(at)}; break;`,
		).join("\n");

	test("a function that joins many records for its length returns them whole", () => {
		const joining = (work: number) => `function pick(n, go) {
	let found
	switch (n) { ${cases(work, (at) => `found = { size: n, at: ${at} }`)} default: found = { size: 0, at: -1 } }
	return found
}
${each(8, (at) => `export function use${at || ""}(n, go) { return pick(n, go).size }`).join("\n")}`;
		expect(reached(joining(4)).called.some(makesObject)).toBe(false);
		expect(reached(joining(0)).called.some(makesObject)).toBe(true);
	});

	test("so does one for a caller that joins many of them for its length", () => {
		const joining = (work: number) => `${place}export function use(n, go) {
	let at
	switch (n) { ${cases(work, (of) => `at = place(${of})`)} default: at = place(n) }
	return at.line + at.column
}`;
		expect(reached(joining(4)).called.some(makesObject)).toBe(false);
		expect(reached(joining(0)).called.some(makesObject)).toBe(true);
	});

	test("a large function gets no second body for one caller", () => {
		const work = each(80, (i) => `sum = sum * ${i} + n`).join("\n");
		const large = (callers: number) => `function place(n) {
	let sum = 0
	${work}
	return { line: sum, column: n }
}
export function use(n) { return place(n).line }
${each(callers, (i) => `export function other${i}(n) { return place(n + ${i}).line }`).join("\n")}`;
		expect(reached(large(0)).called.some(makesObject)).toBe(true);
		expect(reached(large(12)).called.some(makesObject)).toBe(false);
	});

	test("nor does one of few operations that take much code", () => {
		const reading = (
			read: (at: number) => string,
			callers: number,
		) => `function ends(list) {
	return { first: ${each(6, read).join(" + ")}, last: ${each(6, (at) => read(6 + at)).join(" + ")} }
}
${each(callers, (at) => `export function use${at || ""}(list) { return ends(list).first }`).join("\n")}`;
		const makes = (read: (at: number) => string, callers: number) =>
			reached(reading(read, callers)).called.some(makesObject);
		expect(makes((at) => `list[${at}]`, 1)).toBe(true);
		expect(makes((at) => `list[${at}]`, 2)).toBe(false);
		expect(makes((at) => `list.p${at}`, 1)).toBe(false);
	});
});

/**
 * Owner: J. Many results can meet the same phis, and what is asked behind those has one
 * answer for all of them.
 */
describe("what is asked of results that meet at phis is found out once", () => {
	const place = "function place(n) { return { line: n | 0, column: n * 2 } }\n";
	const each = (count: number, text: (at: number) => string) =>
		Array.from({ length: count }, (_, at) => text(at)).join("\n");

	/** The operations and phi inputs that describing the calls of `use` reads, and whether one asks for fields. */
	function describing(source: string, revisits: number) {
		const module = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
			"main.js",
		)!;
		const { owner } = module.outline.families.find(({ name }) => name === "use")!;
		const ir = module.family("use");
		let reads = 0;
		const look = () => reads++;
		const described = describeCalls(
			new Map([
				[
					"use",
					{
						ir: { ...ir, op: watched(ir.op, look), operands: watched(ir.operands, look) },
						owner,
						revisits: new OptionalRevisits(revisits),
					},
				],
			]),
		);
		const requests = described.get("use")?.calls.requests ?? [];
		return { reads, asks: requests.some(({ consumes }) => consumes?.demand) };
	}

	const updated = (joins: number, value: (at: number) => string, use: string) =>
		`${place}export function use(n) {
	let at = ${value(0)}
	${each(joins, (at) => `if (n === ${at}) at = ${value(at)}`)}
	return ${use}
}`;
	const call = (at: number) => `place(${at})`;

	test.each<readonly [name: string, source: (count: number) => string]>([
		["read behind them", (count) => updated(count, call, "at.line")],
		["returned behind them", (count) => updated(count, call, "at")],
		[
			"literals returned behind them",
			(count) => updated(count, (at) => `{ line: ${at} }`, "at"),
		],
		[
			"many phis of one join",
			(count) => `${place}export function use(n) {
	let ${Array.from({ length: count }, (_, at) => `p${at}`).join(", ")}
	if (n) { ${each(count, (at) => `p${at} = place(${at})`)} } else { ${each(count, (at) => `p${at} = place(n)`)} }
	return [${each(count, (at) => `p${at}.line,`)}]
}`,
		],
	])("%s", (_, source) => {
		const [half, whole] = [80, 160].map(
			(count) => describing(source(count), Infinity).reads,
		);
		expect(whole).toBeLessThan(2.5 * half!);
	});

	test("nothing is followed to a phi once the function's quota is spent", () => {
		const joins = 60;
		// A call that takes the value apart keeps this to the followed fields: the late objects, with a share of their own, stop at one.
		const source = `function lineOf(at) { return at.line }
${updated(joins, call, `[${each(2 * joins, () => "at.line,")} lineOf(at)]`)}`;
		const none = describing(source, 0);
		const all = describing(source, Infinity);
		expect(none.asks).toBe(false);
		expect(all.asks).toBe(true);
		expect(all.reads - none.reads).toBeGreaterThan(joins);
		for (const quota of [1, 8, 40]) {
			const { asks, reads } = describing(source, quota);
			expect(asks).toBe(false);
			expect(reads - none.reads, `with ${quota} left`).toBeLessThanOrEqual(4 * quota);
		}
	});
});

describe("private key and value reads can share enumeration results", () => {
	const callsMethod = (source: string) =>
		planUse({ "main.js": source }).ir.op.includes(Op.CallMethod);

	test.each<Case>([
		["keys", "export function use(o) { return Object.keys(o).length }"],
		[
			"keys counted and read by index",
			"export function use(o) { const all = Object.keys(o); return all.length + all[0] }",
		],
		[
			"values under other names, through a local",
			"export function use(table) { const all = Object.values(table); return all.length > 2 }",
		],
		[
			"a join of both",
			"export function use(o, c) { const all = c ? Object.keys(o) : Object.values(o); return all.length }",
		],
		[
			"a pattern",
			"export function use(o) { const { length } = Object.keys(o); return length }",
		],
		[
			"a count inside a handler",
			"export function use(o) { try { return Object.keys(o).length } catch { return -1 } }",
		],
	])("%s", (_, source) => {
		expect(callsMethod(source)).toBe(false);
	});

	test.each<Case>([
		[
			"a write through the array",
			"export function use(o) { const all = Object.keys(o); all[0] = 'updated'; return all.length }",
		],
		["an array that escapes", "export function use(o) { return Object.keys(o) }"],
		["a computed key", "export function use(o, key) { return Object.keys(o)[key] }"],
		[
			"another member",
			"export function use(o) { const all = Object.keys(o); return all.length + all.at }",
		],
		[
			"another binding named `Object`",
			"export function use(o, Object) { return Object.keys(o).length }",
		],
		[
			"a second argument",
			"export function use(o, f) { return Object.keys(o, f()).length }",
		],
		["no argument", "export function use() { return Object.keys().length }"],
	])("not with %s", (_, source) => {
		expect(callsMethod(source)).toBe(true);
	});
});
