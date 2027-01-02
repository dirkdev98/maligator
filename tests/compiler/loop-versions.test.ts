import { expect, test } from "vitest";
import { TypedArrayKind } from "../../src/compiler/abi.ts";
import { FamilyAnalysis } from "../../src/compiler/analysis.ts";
import { ARRAY_VIEW, CalleeTest, Op, ViewTest } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { layoutSites, lengthRead } from "../../src/compiler/sites.ts";
import { planUse } from "./program.ts";

const count = (ir: FamilyIr, ...ops: ReadonlyArray<number>) =>
	ir.op.filter((op) => ops.includes(op)).length;

/** How many loops of `use` got a fast version, by the guards that lead to one. */
function versions(source: string, options?: Parameters<typeof planUse>[1]): number {
	const { ir } = planUse({ "main.js": source }, options);
	return new Set(
		Array.from(ir.op.keys())
			.filter((index) => ir.op[index] === Op.ViewBase)
			.map((index) => ir.position[index]),
	).size;
}

test("a loop that stores at computed positions looks for bytes in unknown objects", () => {
	const { ir } = planUse({
		"main.js": `export function use(input, output) {
			for (let i = 0; i < input.length; i++) {
				output[i * 2] = input[i] & 15;
				output[i * 2 + 1] = input[i] >> 4;
			}
			return output;
		}`,
	});
	const bytes = Array.from(ir.op.keys()).filter(
		(index) => ir.op[index] === Op.IsView && ir.b[index] === TypedArrayKind.uint8,
	);
	expect(new Set(bytes.map((index) => ir.a[index])).size).toBe(ir.params);
});

const overRows = (body: string) => `export function use(rows, given) {
	let sum = 0
	for (const row of rows) { ${body} }
	return sum
}`;

const overBytes = (body: string) => `export function use(view, given) {
	let sum = 0
	for (let i = 0; i < view.byteLength; i++) { ${body} }
	return sum + given
}`;

const overUnits = (body: string) => `export function use(text, given) {
	let sum = 0
	for (let i = 0; i < text.length; i++) { ${body} }
	return sum
}`;

const filled = (body: string, before = "") => `export function use(n, given) {
	const a = new Float64Array(n)
	${before}
	for (let i = 0; i < a.length; i++) { ${body} }
	return a
}`;

test.each<readonly [string, source: string]>([
	["reads and writes typed arrays", filled("a[i] = a[i] * 0.5 + i")],
	["updates an element in place", filled("a[i] += 2; a[i]--")],
	["builds a string", filled("text += a[i]", 'let text = ""')],
	["is in an async function", filled("a[i] = i").replace("function", "async function")],
	["is in a generator", filled("a[i] = i").replace("function", "function*")],
	["leaves early", filled("if (a[i] > 3) break; if (a[i] < 0) continue; a[i] = 1")],
	["stores what may be a Number", filled("a[i] = given")],
	["stores a field of what it was given", filled("a[i] = given.size")],
	["compares with what may be a Number", filled("if (i < given) a[i] = 1")],
	["adds to what may be a Number", filled("sum += a[i]", "let sum = given")],
	[
		"stores where a handler outside it catches",
		filled("try { a[i] = i } catch { return i }"),
	],
	[
		"counts the elements of an Array that are a value",
		`export function use(a, given) {
	let found = 0
	for (let i = 0; i < a.length; i++) if (a[i] === given) found++
	return found
}`,
	],
	[
		"adds up what an Array holds",
		`export function use(a) {
	let sum = 0
	for (let i = 0; i < a.length; i++) sum += a[i]
	return sum
}`,
	],
	[
		"copies an Array up to a limit",
		`export function use(from, to, n) {
	for (let i = 0; i < n; i++) to[i] = from[i]
	return to
}`,
	],
	[
		"adds up what for-of gives of an Array",
		`export function use(a) {
	let sum = 0
	for (const each of a) sum += each
	return sum
}`,
	],
	[
		"leaves for-of with the element it stopped at",
		`export function use(a, given) {
	let found
	for (const each of a) if (each === given) { found = each; break }
	return found
}`,
	],
	["adds up fields of what for-of gives", overRows("sum += row.left + row.right")],
	["compares fields with a Number", overRows("if (row.left > sum) sum = row.left")],
	[
		"reads an element again after it computed with it",
		`export function use(a, b) {
	let sum = 0
	for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) * (a[i] + b[i])
	return sum
}`,
	],
	[
		"counts at the keys that an Array holds",
		`export function use(keys, counts) {
	for (let i = 0; i < keys.length; i++) counts[keys[i]]++
	return counts
}`,
	],
	[
		"moves elements up until it finds a lower one",
		`export function use(a, given) {
	let i = a.length - 2
	while (i >= 0 && a[i] > given) { a[i + 1] = a[i]; i-- }
	return i
}`,
	],
	[
		"calls a method of each element that is copied into it",
		`class Rule { price(by) { return this.net + by } }
export function use(rules) {
	let sum = 0
	for (let i = 0; i < rules.length; i++) sum += rules[i].price(i)
	return sum
}`,
	],
	[
		"calls a method of what it was given that is copied into it",
		`class Rule { price(by) { return this.net * by } }
export function use(a, rule) {
	let sum = 0
	for (let i = 0; i < a.length; i++) sum += rule.price(a[i])
	return sum
}`,
	],
	[
		"calls a method on some turns of an object that it reads a field of on each",
		`class Rule { price(by) { return this.net * by } }
export function use(a, rule) {
	let sum = 0
	for (let i = 0; i < a.length; i++) {
		if (a[i] > 1) sum += rule.price(a[i])
		sum += rule.base
	}
	return sum
}`,
	],
	[
		"calls a function from before it that is copied into it",
		`export const rule = { price: (value) => value * 2 }
export function use(a) {
	const { price } = rule
	let sum = 0
	for (let i = 0; i < a.length; i++) sum += price(a[i])
	return sum
}`,
	],
	[
		"adds what a copied method gives to a string",
		`class Rule { price(by) { return by * 2 } }
export function use(rules) {
	let text = ""
	for (let i = 0; i < rules.length; i++) text += rules[i].price(i)
	return text
}`,
	],
	[
		"compares a field of each element with a value",
		`export function use(rows, given) {
	let found = 0
	for (let i = 0; i < rows.length; i++) if (rows[i].kind === given) found++
	return found
}`,
	],
	[
		"calls back with each element",
		`export function use(a) {
	let sum = 0
	a.forEach((each, i) => { sum += each * i })
	return sum
}`,
	],
	[
		"collects what a callback gives",
		`export function use(a) { return a.map((each) => each * 2) }`,
	],
	[
		"collects the elements that a callback picks",
		`export function use(a, given) { return a.filter((each) => each !== given) }`,
	],
	[
		"goes over a module variable",
		`const weights = JSON.parse("[1, 2]")
export function use(given) {
	let found = 0
	for (let i = 0; i < weights.length; i++) if (weights[i] === given) found++
	return found
}`,
	],
	[
		"computes with a module variable",
		`const factor = JSON.parse("2")
export function use(a) {
	let sum = 0
	for (let i = 0; i < a.length; i++) sum += a[i] * factor
	return sum
}`,
	],
	["rounds what it reads", filled("a[i] = Math.floor(a[i] / 2)")],
	["stores to a module variable", `let last\n${filled("last = i; a[i] = 1")}`],
	[
		"calls back with what adds to a variable around it",
		`export function use(a) {
	let sum = 0
	a.forEach((each) => { sum += each })
	return sum
}`,
	],
	[
		"stores to fields of what for-of gives",
		overRows("row.left = sum; row.right = given"),
	],
	["adds to a field of what for-of gives", overRows("row.sum += row.left * 2")],
	[
		"adds fields of which it takes one for a Number elsewhere",
		overRows("row.x += row.v; if (Math.trunc(row.x) > 9) sum++"),
	],
	["reads the bytes of a `DataView`", overBytes("sum += view.getUint16(i * 2, true)")],
	["writes them", overBytes("view.setInt8(i, view.getInt8(i) + 1)")],
	["reads a string by `charCodeAt`", overUnits("sum += text.charCodeAt(i)")],
	[
		"compares that string with another",
		overUnits("if (text === given) sum += text.charCodeAt(i)"),
	],
	[
		"goes over what the function was called on",
		`export function use(given) {
	let found = 0
	for (let i = 0; i < this.length; i++) if (this[i] === given) found++
	return found
}`,
	],
])("a loop that only %s gets a fast version", (_, source) => {
	expect(versions(source)).toBe(1);
});

test.each<readonly [string, source: string]>([
	["calls a function", filled("a[i] = given(i)")],
	[
		"asks for the kind of what it compares",
		overRows(
			`const { left } = row; if (typeof left !== "string" && left > sum) sum = left`,
		),
	],
	["stores a string", filled('a[i] = "at " + i')],
	["reads another property of the array", filled("a[i] = a.byteLength")],
	[
		"calls a method that one of two classes has",
		`class One { price(by) { return by + 1 } }
class Two { price(by) { return by + 2 } }
export function use(rules) {
	let sum = 0
	for (let i = 0; i < rules.length; i++) sum += rules[i].price(i)
	return sum
}`,
	],
	[
		"does more with a method than call it",
		`class Rule { price(by) { return by + 1 } }
export function use(rules, seen) {
	let last
	for (let i = 0; i < rules.length; i++) { last = rules[i].price; seen[i] = last(i) }
	return last
}`,
	],
	["catches what it throws and goes on", filled("try { a[i] = i } catch { n-- }")],
	[
		"builds a string of what an Array holds",
		`export function use(a) {
	let text = ""
	for (let i = 0; i < a.length; i++) text += a[i]
	return text
}`,
	],
	[
		"stores further along an Array with every turn, which may be past its end",
		`export function use(n) {
	const a = [n]
	for (let i = 0; i < n; i++) a[i + 1] = a[i]
	return a
}`,
	],
	[
		"reads the arguments of its call, which needs no object for them",
		`export function use() {
	let sum = 0
	for (let i = 0; i < arguments.length; i++) sum += arguments[i]
	return sum
}`,
	],
	[
		"calls a function with what for-of gives",
		`export function use(a, given) {
	for (const each of a) given(each)
}`,
	],
	["adds up the lengths of what an Array holds", overRows("sum += row.length")],
	["stores lengths", overRows("row.length = sum")],
	["adds fields that may be strings", overRows("row.name += row.suffix")],
	[
		"calls back with an array that others see",
		`export function use(a, seen) {
	const out = []
	seen.out = out
	a.forEach((each) => { out[out.length] = each })
	return out
}`,
	],
	[
		"reads fields and no element",
		`export function use(n, given) {
	let sum = 0
	for (let i = 0; i < n; i++) sum += given.size * i
	return sum
}`,
	],
	[
		"reads the characters of a string",
		`export function use(n) {
	const text = String(n)
	let ones = 0
	for (let i = 0; i < text.length; i++) if (text[i] === "1") ones++
	return ones
}`,
	],
	[
		"waits in every turn",
		`export async function use(n) {
	const a = new Float64Array(n)
	for (let i = 0; i < a.length; i++) a[i] = await i
	return a
}`,
	],
	[
		"keeps an accessor of a `DataView`",
		overBytes("sum += view.getInt8(i); given = view.getInt8"),
	],
	["calls one on another object", overBytes("sum += view.getInt8.call(given, i)")],
	["orders bytes by what may be no boolean", overBytes("sum += view.getInt16(i, given)")],
	[
		"adds to a string while it reads one, which may keep its units elsewhere after",
		`export function use(text) {
	let more = ""
	for (let i = 0; i < text.length; i++) more += text.charCodeAt(i)
	return more
}`,
	],
	[
		"wants one value to be a string and a Number",
		overUnits("sum += +text + text.charCodeAt(i)"),
	],
	[
		"keeps a `charCodeAt`",
		overUnits("sum += text.charCodeAt(i); given = text.charCodeAt"),
	],
	["calls one on something else", overUnits("sum += text.charCodeAt.call(given, i)")],
])("a loop that %s runs as it is", (_, source) => {
	expect(versions(source)).toBe(0);
});

test("a loop gets a fast version where its function was copied into one without a loop", () => {
	expect(
		versions(`function total(from) {
	let sum = 0
	for (let i = 0; i < 9; i++) sum += from.list[i]
	return sum
}
export function use(list, given) { return total({ list }) * given }`),
	).toBe(1);
});

test.each([
	[
		"for-of gets a fast version only where no program can give iterators another end",
		`export function use(a, given) {
	let found = 0
	for (const each of a) if (each === given) found++
	return found
}`,
	],
	[
		"calls of `DataView` accessors get one only where no program can replace those",
		overBytes("sum += view.getInt8(i)"),
	],
])("%s", (_, source) => {
	expect([versions(source), versions(source, { mutablePrimordials: true })]).toEqual([
		1, 0,
	]);
});

test.each<readonly [string, body: string, tests: number]>([
	["once for all the reads of one object", "sum += row.left + row.right + row.kind", 1],
	[
		"once for each of two objects",
		"sum += row.left + given.left + row.right + given.right",
		2,
	],
	[
		"once where every way to a read passes another",
		"if (row.kind === given) sum += row.left; else sum += row.right",
		1,
	],
	[
		"again for a read that a way gets to without one",
		"if (given === 1) sum += row.left; else sum += row.right; sum += row.kind",
		3,
	],
])("each turn of a fast version tests the shape of an object %s", (_, body, tests) => {
	const { ir } = planUse({ "main.js": overRows(body) });
	expect(count(ir, Op.Fields)).toBe(tests);
});

/** Of each element that the fast versions in `use` read: what kind of array they take it from. */
function viewsRead(source: string): ReadonlyArray<number> {
	const { ir } = planUse({ "main.js": source });
	return Array.from(ir.op.keys())
		.filter((index) => ir.op[index] === Op.ViewRead)
		.map((index) => ir.a[index]!);
}

const reads = (before: string) => `export function use(a, n, given) {
	${before}
	let sum = 0
	for (let i = 0; i < n; i++) sum += view[i]
	return sum
}`;

test.each<readonly [string, source: string]>([
	["a constructor makes", reads("const view = new Uint32Array(given)")],
	["a constructor makes of other values", reads("const view = Uint32Array.from(given)")],
	[
		"a constructor makes of its arguments",
		reads("const view = Uint32Array.of(n, given)"),
	],
	[
		"a method gives of another one",
		reads("const view = new Uint32Array(n).fill(given).subarray(1)"),
	],
	["a variable of the module holds", `const view = new Uint32Array(8)\n${reads("")}`],
	[
		"a variable of the module holds, made of other values",
		`const view = Uint32Array.from([1, 2])\n${reads("")}`,
	],
])("a fast version reads elements of the kind of typed array that %s", (_, source) => {
	expect(viewsRead(source)).toEqual([TypedArrayKind.uint32]);
});

test("the guard finds the method that a loop calls, also when it reads a variable first", () => {
	const { ir } = planUse({
		"main.js": `const kinds = JSON.parse("{}")
class Token { isWord() { return this.kind === kinds.word } }
export const words = [new Token()]
export function use(tokens) {
	let count = 0
	for (let i = 0; i < tokens.length; i++) if (tokens[i].isWord()) count++
	return count
}`,
	});
	const ordinary = ir.op.findIndex(
		(op, at) => op === Op.IsCallee && ir.c[at] === CalleeTest.calls,
	);
	expect(ir.op.indexOf(Op.ModuleRead)).toBeLessThan(ordinary);
	expect(ir.a[ir.op.indexOf(Op.SiteMethod)]).toBe(ir.a[ordinary]);
});

test("a class that has the name of a typed array says nothing about elements", () => {
	expect(
		viewsRead(
			`class Uint32Array extends Array {}\nconst view = Uint32Array.of(1, 2)\n${reads("")}`,
		),
	).toEqual([ARRAY_VIEW]);
});

test("a read of a field in a fast version asks the site of the read it copies", () => {
	const { ir } = planUse({ "main.js": overRows("sum += row.left + row.right") });
	const analysis = FamilyAnalysis.begin(ir, "arm64");
	const { state } = layoutSites(analysis, new Set(), undefined);
	analysis.finish();
	const sitesOf = (op: number) =>
		Array.from(ir.op.keys())
			.filter((index) => ir.op[index] === op)
			.map((index) => state.get(index));
	expect(sitesOf(Op.FieldSlot)).toEqual(sitesOf(Op.GetNamed));
});

test.each([
	["what a function is given", "", "view"],
	["a variable of the module", "const view = new Uint32Array(256)", ""],
])("the guard asks the site of a read of the length of %s", (_, before, given) => {
	const { ir } = planUse({
		"main.js": `${before}
export function use(${given}) {
	${given && "view = new Uint32Array(view)"}
	let sum = 0
	for (let i = 0; i < view.length; i++) sum += view[i]
	return sum
}`,
	});
	const guard = ir.op.indexOf(Op.IsView);
	expect(ir.c[guard]! & ViewTest.length).not.toBe(0);
	expect(ir.op[lengthRead(ir, ir.a[guard]!)]).toBe(Op.GetNamed);
});

const ofFields = (body: string) => `export function use(held, n, given) {
	let last = given
	let sum = 0
	for (let i = 0; i < n; i++) { ${body} }
	return sum
}`;

/** Per test of a shape in `use`: whether the guard does it, so once for the whole loop. */
function testedOnce(source: string): ReadonlyArray<boolean> {
	const { ir } = planUse({ "main.js": source });
	return Array.from(ir.op.keys())
		.filter((index) => ir.op[index] === Op.Fields)
		.map((index) => index < ir.op.indexOf(Op.Phi) || !isInLoop(ir, index));
}

/** Whether a jump after `index` leads back to before it. */
function isInLoop(ir: FamilyIr, index: number): boolean {
	return Array.from(ir.op.keys()).some(
		(at) =>
			at > index &&
			((ir.op[at] === Op.Jump && ir.blockStart[ir.a[at]!]! <= index) ||
				(ir.op[at] === Op.Branch &&
					[ir.b[at]!, ir.c[at]!].some((block) => ir.blockStart[block]! <= index))),
	);
}

test.each<readonly [string, body: string, once: ReadonlyArray<boolean>]>([
	["of an object from before it once", "sum += held.gain * i + held.offset", [true]],
	["that it stores to once", "held.count += i", [true]],
	[
		"of an object that only some turns read when they do",
		"if (i & 1) sum += held.gain",
		[false],
	],
	["of what a field of it keeps once", "sum += held.inner.gain * i", [true, true]],
	["of what it reads there on every turn", "sum += given[i].gain", [false]],
])("a loop over fields tests the shape %s", (_, body, once) => {
	expect(testedOnce(ofFields(body))).toEqual(once);
});

test("a loop over fields that assumed too much runs as it is", () => {
	expect(testedOnce(ofFields("if (i & 1) last = i; held.gain = last & 2"))).toEqual([]);
});

test.each([
	["from before it", "held.gain = held - i"],
	["that it reads from another", "const inner = held.inner; inner.gain = inner - i"],
])("a loop that calculates with an object %s runs as it is", (_, body) => {
	expect(testedOnce(ofFields(body))).toEqual([]);
});

test.each([
	["an element or something else", "sum ^= given[row] ?? 1"],
	["a field or nothing", "sum ^= given?.size"],
])("a loop takes what is %s for a Number before it calculates", (_, body) => {
	const { ir } = planUse({ "main.js": overRows(body) });
	const guessed = Array.from(ir.op.keys()).filter(
		(index) => ir.op[index] === Op.GuessNumber && ir.op[ir.a[index]!] === Op.Phi,
	);
	expect(guessed).toHaveLength(1);
});

/** Per Array that a guard in `use` looks at: whether it may have holes. */
function takesHoles(
	source: string,
	options?: Parameters<typeof planUse>[1],
): ReadonlyArray<boolean> {
	const { ir } = planUse({ "main.js": source }, options);
	return Array.from(ir.op.keys())
		.filter((index) => ir.op[index] === Op.IsView && ir.b[index] === ARRAY_VIEW)
		.map((index) => (ir.c[index]! & ViewTest.holes) !== 0);
}

const overArray = (body: string) => `export function use(a, given) {
	let sum = 0
	for (let i = 0; i < a.length; i++) { ${body} }
	return sum
}`;

test.each<readonly [string, source: string, holes: ReadonlyArray<boolean>]>([
	["asks whether one is missing", overArray("if (a[i] === undefined) sum++"), [true]],
	["takes another value for a missing one", overArray("sum += a[i] ?? 0"), [true]],
	[
		"skips what for-of gives for a missing one",
		`export function use(a) {
	let sum = 0
	for (const each of a) if (each !== undefined) sum += each
	return sum
}`,
		[true],
	],
	["compares them with a value", overArray("if (a[i] === given) sum++"), [false]],
	["takes every one for a Number", overArray("sum += a[i]"), [false]],
	[
		"takes one for a Number before it asks",
		overArray("sum += a[i]; if (a[i] === undefined) sum++"),
		[false],
	],
	["stores to it too", overArray("if (a[i] === undefined) a[i] = 0"), [false]],
	[
		"copies what isn't missing to another",
		`export function use(a, given) {
	for (let i = 0; i < a.length; i++) if (i < given.length && a[i] !== undefined) given[i] = a[i]
}`,
		[true, false],
	],
])(
	"whether a fast version takes an Array with holes, for a loop over its elements that %s",
	(_, source, holes) => {
		expect(takesHoles(source)).toEqual(holes);
	},
);

test("no Array with holes runs a fast version where a program can give prototypes elements", () => {
	expect(takesHoles(overArray("sum += a[i] ?? 0"), { mutablePrimordials: true })).toEqual(
		[false],
	);
});

test("the guard asks once whether a value from before the loop is a Number", () => {
	const { ir } = planUse({ "main.js": filled("a[i] = given & i ^ given") });
	expect(count(ir, Op.TypeofIs)).toBe(1);
});

test("the guard asks once about an object, however often the loop reads the variable of it", () => {
	const { ir } = planUse({
		"main.js": `export function use() {
	let sum = 0
	for (let i = 0; i < this.length; i++) sum += this[i] * this[i]
	return sum
}`,
	});
	expect(count(ir, Op.IsView)).toBe(1);
});

test("a loop asks once ahead of it about each integer that a key counts from", () => {
	const source = (key: string) => `export function use(a, from, by) {
	for (let i = from; i < a.length; i++) a[${key}] = 0
}`;
	const integers = (key: string) =>
		count(planUse({ "main.js": source(key) }).ir, Op.Int32Of, Op.GuessNumber);
	expect(integers("i")).toBe(1);
	expect(integers("i + by")).toBe(2);
});

test("a loop that assumed too much runs as it is, next to one that assumed nothing", () => {
	expect(
		versions(`export function use(n, given) {
	const a = new Float64Array(n)
	for (let i = 0; i < a.length; i++) a[i] = i
	let last = given
	for (let i = 0; i < a.length; i++) { if (i & 1) last = i; a[i] = last & 2 }
	return a
}`),
	).toBe(1);
});

test("only the inner loop of two gets a fast version", () => {
	const { ir } = planUse({
		"main.js": `export function use(n) {
	const a = new Float64Array(n * n)
	for (let y = 0; y < n; y = y + 1 | 0) {
		a[y] = y
		for (let x = 0; x < a.length; x++) a[x] += y
	}
	return a
}`,
	});
	expect(count(ir, Op.ViewBase)).toBe(1);
	// The outer loop's store, and the inner loop's read and store as they were.
	expect(count(ir, Op.GetElement, Op.SetElement)).toBe(3);
});

/** Per access of the fast version in `use`, in source order: whether it compares its key with the length. */
function compared(source: string): ReadonlyArray<boolean> {
	const { ir } = planUse({ "main.js": source });
	return Array.from(ir.op.keys())
		.filter((index) => ir.op[index] === Op.ViewRead || ir.op[index] === Op.ViewWrite)
		.map((index) => ir.c[index]! > (ir.op[index] === Op.ViewRead ? 3 : 4));
}

test("an access below the length that the loop counts to compares nothing", () => {
	expect(compared(filled("a[i] = a[i] + 1"))).toEqual([false, false]);
});

test("an access at another key compares it with the length", () => {
	expect(compared(filled("a[i] = a[i + 1]"))).toEqual([true, false]);
});

test("a counter that may be negative or a fraction compares at every access", () => {
	expect(
		compared(`export function use(n) {
	const a = new Float64Array(n)
	for (let i = -1; i < a.length; i++) a[i] = i
	for (let i = 0; i < a.length; i += 0.5) a[i] = i
	return a
}`),
	).toEqual([true, true]);
});

test("the guard compares a limit from before the loop once for each array", () => {
	const source = `export function use(n) {
	const m = n | 0
	const a = new Float64Array(m)
	const b = new Int32Array(m)
	for (let i = 0; i < m; i++) a[i] = b[i]
	return a
}`;
	const { ir } = planUse({ "main.js": source });
	expect(compared(source)).toEqual([false, false]);
	expect(count(ir, Op.Le)).toBe(2);
});

test("a loop over what its module takes for a typed array is as fast for an Array", () => {
	const { ir } = planUse({
		"main.js": `export function use(a) {
	let sum = 0
	for (let i = 0; i < a.length; i++) sum += a[i]
	return sum
}
export const known = () => use(new Float64Array(8))`,
	});
	const kinds = Array.from(ir.op.keys())
		.filter((index) => ir.op[index] === Op.IsView)
		.map((index) => ir.b[index]);
	expect(kinds).toEqual([TypedArrayKind.float64, ARRAY_VIEW]);
});
