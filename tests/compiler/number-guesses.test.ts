import { expect, test } from "vitest";
import { Op, ViewTest } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/**
 * The operations in `use` whose results are taken for Numbers, in order. The fast version
 * of a loop repeats a guess about what it reads at a base or from a field, which is left out.
 */
function guessed(source: string): ReadonlyArray<number> {
	const { ir } = planUse({ "main.js": source });
	const isShared = (read: number) =>
		ir.op[read] === Op.ViewRead && ir.c[ir.operands[ir.b[read]! + 2]!] === ViewTest.asks;
	return Array.from(ir.op.keys())
		.filter((index) => ir.op[index] === Op.GuessNumber)
		.map((index) => ir.a[index]!)
		.map((read) => (isShared(read) ? Op.GetElement : ir.op[read]!))
		.filter((op) => op !== Op.ViewRead && op !== Op.FieldRead);
}

/** Whether `use` takes a parameter for a Number before it enters a loop. */
function guessesBeforeLoop(source: string): boolean {
	const { ir } = planUse({ "main.js": source });
	return ir.op.indexOf(Op.GuessNumber) < ir.op.indexOf(Op.Phi);
}

const loop = (body: string, before = "let sum = 0", after = "return sum") =>
	`export function use(rows, given, call) {
	${before}
	for (let i = 0; i < rows.length; i++) { ${body} }
	${after}
}`;

test.each<readonly [string, source: string, values: ReadonlyArray<number>]>([
	["an element", loop("sum += rows[i]"), [Op.GetElement]],
	["a property", loop("sum += rows[i].size"), [Op.GetNamed]],
	["the result of a call", loop("sum += call(i)"), [Op.CallValue]],
	["what it stores as an element", loop("rows[i] = rows[i] * 2"), [Op.GetElement]],
	[
		"both sides of what is added to a Number",
		loop("sum += rows[i].from + rows[i].to"),
		[Op.GetNamed, Op.GetNamed],
	],
	[
		"what arithmetic goes on with",
		loop("sum = rows[i] * 2 - sum", "let sum = given"),
		[Op.Param, Op.GetElement],
	],
	[
		"a value once for all its uses",
		loop("const row = rows[i]; sum += row * row + row"),
		[Op.GetElement],
	],
	[
		"what a variable holds in a handler",
		loop("let last = 0; try { last = given.size; call(i) } catch { sum += last * 2 }"),
		[Op.Phi],
	],
])("a loop that computes with %s takes it for a Number", (_, source, values) => {
	expect(guessed(source)).toEqual(values);
});

test.each<readonly [string, source: string]>([
	["builds a string", loop("text += rows[i]", 'let text = ""', "return text")],
	["puts a string in front", loop('sum = rows[i] + ": " + sum')],
	["adds two values that nothing is known of", loop("sum += rows[i]", "let sum = given")],
	["computes what nothing goes on with", loop("call(rows[i] * 2)")],
	["starts over from a string", loop('sum = i & 1 ? sum + rows[i] : "none"')],
	[
		"does much else for each sum",
		loop(`sum += rows[i]; ${"call(rows[i].from, rows[i].to); ".repeat(20)}`),
	],
	[
		"asked what it computes with",
		loop('const row = rows[i]; if (typeof row === "number") sum += row'),
	],
])("a loop that %s takes nothing for a Number", (_, source) => {
	expect(guessed(source)).toEqual([]);
});

test("a value from before the loop is asked about there, when every turn computes with it", () => {
	expect(guessesBeforeLoop(loop("sum += given * 3"))).toBe(true);
	expect(guessesBeforeLoop(loop("if (rows[i]) sum += given * 3"))).toBe(false);
});

const straight = (body: string) =>
	`export function use(a, b, call) { ${body}; return (a - b) * a + b * 2 - a / b }`;

test("a function without a loop that mostly computes takes what it is given for Numbers", () => {
	expect(guessed(straight(""))).toEqual([Op.Param, Op.Param]);
});

test.each([
	["does much else", straight("call(a.from, a.to); ".repeat(9))],
	["builds a string", 'export function use(a, b) { return "" + a + b + a + b + a }'],
])("a function without a loop that %s takes nothing for a Number", (_, source) => {
	expect(guessed(source)).toEqual([]);
});

const table = (body: string) => `export function use(a, at, call) { ${body} }
export const known = () => use(new Int32Array(8), 1, String)`;
const rounds = (step: (at: number) => string) =>
	Array.from({ length: 8 }, (_, at) => step(at)).join("; ");

test("a function takes the elements of a typed array that it mostly computes with for Numbers", () => {
	const source = table(
		`let x = at | 0; ${rounds((at) => `x ^= a[x + ${at}]`)}; return x`,
	);
	expect(guessed(source)).toEqual(Array(8).fill(Op.GetElement));
});

test.each([
	[
		"compares them",
		table(`return ${rounds((at) => `a[${at}] === at`).replaceAll(";", " ||")}`),
	],
	["builds a string", table(`let x = ""; ${rounds((at) => `x += a[${at}]`)}; return x`)],
	["computes with few", table("return a[at] ^ a[at + 1]")],
])("a function that %s takes no elements for Numbers", (_, source) => {
	expect(guessed(source)).toEqual([]);
});

const counting = (from: string, body: string) =>
	`export function use(rows, given, call) {
	for (let i = ${from}; i < rows.length; i++) ${body}
}`;

test("a counter of elements that starts at any Number is taken for an integer", () => {
	expect(guessed(counting("Number(given)", "call(rows[i])"))).toEqual([Op.ToNumber]);
});

test.each([
	["an element", "call(rows[i])"],
	["a unit", "call(rows.charCodeAt(i))"],
	["a unit by the method itself", "call(String.prototype.charCodeAt.call(rows, i))"],
])("a loop down from a length to read %s takes the length for an integer", (_, body) => {
	const source = `export function use(rows, given, call) {
		for (let i = rows.length - 1; i >= 0; i--) ${body}
	}`;
	expect(guessed(source)).toEqual([Op.GetNamed]);
});

const trying = (from: string, body: string) => `export function use(rows, given, call) {
	let at = ${from}
	while (call(at)) {
		try { ${body} } catch { call() }
		call(rows[at])
	}
}`;

test("a counter that a handler goes on with is taken for an integer where it starts", () => {
	expect(guessed(trying("Number(given)", "at++; call(at); at++; call(at)"))).toEqual([
		Op.ToNumber,
	]);
});

test.each<readonly [string, source: string]>([
	["starts at a fraction", counting("Number(given) / 2", "call(rows[i])")],
	["is no place of an element", counting("Number(given)", "call(i)")],
	[
		"starts over from any Number before a handler goes on with it",
		trying("0", "at = Number(given) + at; call(at); at = Number(given); call(at)"),
	],
	[
		"another loop only reads from",
		`export function use(given, rows, call) {
	let i = Number(given)
	while (call(i)) i++
	const next = i + 1
	while (call(rows[next]));
}`,
	],
])("a counter that %s stays any Number", (_, source) => {
	expect(guessed(source)).toEqual([]);
});
