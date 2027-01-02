import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readPack } from "../../src/driver/pack.ts";
import {
	buildsNative,
	hostTarget,
	preparedPack,
	prepareHostPack,
} from "../poc/support.ts";
import {
	helperCountObjects,
	readHelperCounts,
	redirectHelpers,
} from "./helper-counts.ts";
import type { HelperCounter } from "./helper-counts.ts";
import { ProgramHarness } from "./program.ts";

const iterations = 1_000;
const warmup = 4;
const half = iterations / 2;

type BoundedHelper = Exclude<HelperCounter, "toString">;
type Bounds = Partial<Record<BoundedHelper, readonly [minimum: number, maximum: number]>>;
interface Run {
	readonly mode: string;
	readonly calls: Bounds;
	readonly args?: ReadonlyArray<string>;
	readonly env?: NodeJS.ProcessEnv;
}

interface PathRow {
	readonly name: string;
	readonly source: string;
	readonly runs: ReadonlyArray<Run>;
	readonly pack?: "precise" | "mutable";
}

const noSlowPath = [0, warmup] as const;
const everyTime = [iterations, iterations + warmup] as const;
const afterChange = [half, half + warmup] as const;
/** The runtime constructs until it knows what the instances of a class end up like. */
const untilLearned = [1, 40] as const;
/** The runtime reads a concatenated text by position until that costs as much as a flat copy. */
const untilFlat = [1, half - 1] as const;

function guarded(counter: BoundedHelper): ReadonlyArray<Run> {
	return [
		{ mode: "hit", calls: { [counter]: noSlowPath } },
		{ mode: "miss", calls: { [counter]: everyTime } },
		{ mode: "change", calls: { [counter]: afterChange } },
	];
}

function arithmetic(
	name: string,
	expression: string,
	inputs: string,
	runs: ReadonlyArray<Run> = guarded("binary"),
): PathRow {
	return {
		name,
		source: `
function probe(n, cut, a, b, c, wanted) {
  let matches = 0, value;
  for (let i = 0; i < n; i++) {
    const x = i < cut ? a : b;
    value = ${expression};
    if (value === wanted) matches++;
  }
  return [matches, value];
}
export function run(mode, n) {
  const cut = mode === "miss" ? 0 : mode === "change" ? n / 2 : n;
  const [a, b, c, wanted] = ${inputs};
  return probe(n, cut, a, b, c, wanted);
}`,
		runs,
	};
}

const numeric: ReadonlyArray<PathRow> = [
	arithmetic("addition of int32s and boxed strings", "x + c", '[5, "5", 2, 7]'),
	arithmetic("division of double or coerced dividends", "x / c", '[6.5, "6.5", 2, 3.25]'),
	arithmetic("remainder by a constant", "x % 7", '[15, "15", 0, 1]'),
	arithmetic(
		"remainder by a variable",
		"x % c",
		'[15, "15", mode === "other" ? 9 : 7, 1]',
		[...guarded("binary"), { mode: "other", calls: { binary: noSlowPath } }],
	),
	arithmetic(
		"overflow and signed zero on multiplication",
		"x * c",
		'[2147483647, -0, mode === "negative" ? -2 : 2, 0]',
		[
			{ mode: "hit", calls: { binary: noSlowPath } },
			{ mode: "change", calls: { binary: noSlowPath } },
			{ mode: "negative", calls: { binary: noSlowPath } },
		],
	),
	arithmetic(
		"fused less-than and truthiness",
		"x < c && x ? 1 : 0",
		'[0.5, "0.5", 1, 1]',
		[
			{ mode: "hit", calls: { binary: noSlowPath } },
			{ mode: "miss", calls: { binary: everyTime } },
			{ mode: "change", calls: { binary: afterChange } },
		],
	),
	arithmetic(
		"fused comparisons at NaN and signed zero",
		"x === c && !(x < c) && !x ? 1 : 0",
		'[mode === "negative" ? -0 : 0, NaN, 0, 1]',
		[
			{
				mode: "hit",
				calls: { binary: noSlowPath, strictEquals: noSlowPath },
			},
			{
				mode: "negative",
				calls: { binary: noSlowPath, strictEquals: noSlowPath },
			},
			{
				mode: "change",
				calls: { binary: noSlowPath, strictEquals: noSlowPath },
			},
		],
	),
];

/** What a store writes: a Number, or a reference that the collector has to hear of. */
const storedKinds = [
	{ kind: "Number", stored: "i", read: (value: string) => value },
	{
		kind: "reference",
		stored: "cells[i & 1]",
		read: (value: string) => `(${value} === cells[i & 1] ? 2 : 1)`,
	},
];

const fields: ReadonlyArray<PathRow> = [
	"compact",
	"embedded",
	"external",
	"class",
].flatMap((storage) =>
	storedKinds.map(({ kind, stored, read }) => ({
		name: `named ${kind} reads and writes with ${storage} storage`,
		source: `
const cells = [{ n: 1 }, { n: 2 }];
function probe(n, changeAt, object, change) {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (i === changeAt) change(object);
    object.answer = ${stored};
    sum += ${read("object.answer")};
  }
  return sum;
}
export function run(mode, n) {
  let calls = 0, value = 0;
  let object = ${
		storage === "embedded"
			? "{ answer: 0, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 }"
			: storage === "class"
				? "class { static answer = 0; }"
				: storage === "external"
					? "Object.create(Object.prototype)"
					: "{ answer: 0 }"
	};
  for (let i = 0; i < ${storage === "compact" || storage === "class" ? 0 : 12}; i++)
    object["field" + i] = i;
  const change = (target) => Object.defineProperty(target, "answer", {
    get() { calls++; return value + 1; },
    set(next) { calls++; value = next; },
  });
  const result = probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, object, change);
  return [result, calls];
}`,
		runs: [
			{
				mode: "hit",
				calls: { getNamed: noSlowPath, setNamed: noSlowPath, storeField: noSlowPath },
			},
			{ mode: "miss", calls: { getNamed: everyTime, setNamed: everyTime } },
			{ mode: "change", calls: { getNamed: afterChange, setNamed: afterChange } },
		],
	})),
);

const lengths: ReadonlyArray<PathRow> = ["string", "array"].map((kind) => ({
	name: `${kind} length and the receiver guard`,
	source: `
function probe(n, cut, good, other) {
  let count = 0;
  for (let i = 0; i < n; i++) {
    const receiver = i < cut ? good : other;
    count += receiver.length;
  }
  return count;
}
export function run(mode, n) {
  let calls = 0;
  const other = { get length() { return ++calls; } };
  const sum = probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n,
    ${kind === "string" ? '"crane"' : "[1, 2, 3]"}, other);
  return [sum, calls];
}`,
	runs: guarded("getNamed"),
}));

const privateHits = {
	getNamed: noSlowPath,
	requirePrivate: noSlowPath,
	setNamed: noSlowPath,
	storeField: noSlowPath,
};
const privateMembers: PathRow = {
	name: "private fields and methods by the objects that have them",
	source: `
class Tally {
  #count = 1;
  #step() { return 2; }
  static probe(n, one, other) {
    let rejected = 0;
    for (let i = 0; i < n; i++) {
      const tally = i & 1 ? one : other;
      try { tally.#count = tally.#count + 1; } catch { rejected++; }
      try { rejected += tally.#step(); } catch { rejected += 100; }
    }
    return [rejected, one.#count];
  }
}
class Named extends Tally { name = "named"; }
export function run(mode, n) {
  const wide = new Tally();
  if (mode === "wide") for (let i = 0; i < 12; i++) wide["field" + i] = i;
  return Tally.probe(n, wide,
    mode === "subclass" ? new Named() : mode === "foreign" ? new Proxy(wide, {}) : new Tally());
}`,
	runs: [
		...["hit", "subclass", "wide"].map((mode) => ({ mode, calls: privateHits })),
		{
			mode: "foreign",
			calls: { getNamed: afterChange, requirePrivate: afterChange },
		},
	],
};

const typedKinds = [
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float32Array",
	"Float64Array",
];

const typed: PathRow = {
	name: "typed array reads and writes by kind",
	source: `
function probe(n, target, key, changeAt, change, values) {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (i === changeAt) change(target);
    target[key] = values[i & 7];
    sum += target[key] ?? 73;
  }
  return sum;
}
export function run(mode, n, kind) {
  const Type = globalThis[kind];
  const target = mode === "resizable" ? new Type(new ArrayBuffer(Type.BYTES_PER_ELEMENT, { maxByteLength: 32 })) : new Type(1);
  const values = [1.5, 2.5, 255.5, -12, 4294967295, 1000000000.1, 4294967297, -0.5];
  const detach = (view) => view.buffer.transfer();
  const key = mode === "miss" ? 1 : mode === "wide-key" ? 2 ** 32 : 0;
  const sum = probe(n, target, key, mode === "change" ? n / 2 : -1, detach, values);
  return [sum, target[0]];
}`,
	runs: [
		...typedKinds.flatMap((kind) => [
			{
				mode: "hit",
				args: [kind],
				calls: { getElement: noSlowPath, setElement: noSlowPath },
			},
			{
				mode: "miss",
				args: [kind],
				calls: { getElement: everyTime, setElement: everyTime },
			},
			{
				mode: "change",
				args: [kind],
				calls: { getElement: afterChange, setElement: afterChange },
			},
		]),
		...["wide-key", "resizable"].map((mode) => ({
			mode,
			args: ["Uint32Array"],
			calls: { getElement: everyTime, setElement: everyTime },
		})),
	],
};

const mathNames = ["sqrt", "abs", "min", "max", "floor", "ceil", "trunc", "round"];
const math = [...mathNames, "sign", "imul"].map((name) =>
	arithmetic(
		`Math.${name} with Numbers and coercion`,
		`Math.${name}(x${["min", "max", "imul"].includes(name) ? ", c" : ""})`,
		`[mode === "zeros" ? -0 : mode === "large" ? 2 ** 70 : mode === "nan" ? NaN
			: mode === "near-tie" ? 0.49999999999999994 : mode === "negative-tie" ? -0.5
			: mode === "infinite" ? -Infinity : -2.5, { valueOf() { return 2.5; } }, ${name === "imul" ? 3 : 0}, 2]`,
		[
			{
				mode: "hit",
				calls: { builtin: noSlowPath, callDispatched: noSlowPath },
			},
			{
				mode: "zeros",
				calls: { builtin: noSlowPath, callDispatched: noSlowPath },
			},
			{
				mode: "large",
				calls: { builtin: noSlowPath, callDispatched: noSlowPath },
			},
			{
				mode: "nan",
				calls: { builtin: noSlowPath, callDispatched: noSlowPath },
			},
			...(name === "round"
				? ["near-tie", "negative-tie", "infinite"].map((mode) => ({
						mode,
						calls: { builtin: noSlowPath, callDispatched: noSlowPath },
					}))
				: []),
			{ mode: "miss", calls: { builtin: everyTime, callDispatched: noSlowPath } },
			{ mode: "change", calls: { builtin: afterChange, callDispatched: noSlowPath } },
		],
	),
);

const caches: ReadonlyArray<PathRow> = [
	{
		name: "fields read before and after a test of an unboxed Number",
		source: `
function probe(n, first, second, buffer) {
  const numbers = new Float64Array(buffer);
  let changed = 0;
  for (let i = 0; i < n; i++) {
    const item = (i & 1) === 0 ? first : second;
    const number = numbers[i & 7];
    const left = item.left;
    if (number === undefined) return changed;
    if (item.right !== left) changed++;
  }
  return changed;
}
export function run(mode, n) {
  const make = (value) => ({ left: value, middle: 1, right: value });
  return probe(n, make(3), make(4), new Float64Array(8).fill(0.5).buffer);
}`,
		runs: [{ mode: "hit", calls: { getNamed: noSlowPath } }],
	},
	{
		name: "cached immutable global and accessor fallback",
		source: `
// Reads it once in every round, but is too large to be copied into its caller.
function probe(n, first, last) {
  let total = 0;
  for (let i = 0; i < n; i++) total += i === first ? pathEvidenceGlobal : i === last ? -pathEvidenceGlobal : pathEvidenceGlobal % 7;
  return total;
}
export function run(mode, n) {
  let gets = 0;
  Object.defineProperty(globalThis, "pathEvidenceGlobal",
    mode === "miss" ? { get() { gets++; return 17; } } : { value: 17 });
  return [probe(n, 3, n - 1), gets];
}`,
		runs: [
			{ mode: "hit", calls: { global: noSlowPath } },
			{ mode: "miss", calls: { global: everyTime } },
		],
	},
	...(
		[
			["a class that is made once", "class Box {", "getNamed"],
			[
				"a class that can be made again",
				"let Box; for (const _ of [0]) Box = class {",
				"loadPrivate",
			],
		] as const
	).map(([of, start, helper]) => ({
		name: `private reads of ${of}, missing brands and proxies`,
		source: `
${start}
  #value = 11;
  probeRead(receiver, n, cut, miss) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      try { total += (i < cut ? receiver : miss).#value; }
      catch (error) { if (error instanceof TypeError) total--; }
    }
    return total;
  }
}
export function run(mode, n) {
  const box = new Box();
  const miss = new Proxy(box, {});
  return box.probeRead(box, n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, miss);
}`,
		runs: guarded(helper),
	})),
	{
		name: "private methods, missing brands and proxies",
		source: `
class Box {
  #value = 11;
  #read() { return this.#value; }
  probeCall(receiver, n, cut, miss) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      try { total += (i < cut ? receiver : miss).#read(); }
      catch (error) { if (error instanceof TypeError) total--; }
    }
    return total;
  }
}
export function run(mode, n) {
  const box = new Box();
  const miss = new Proxy(box, {});
  return box.probeCall(box, n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, miss);
}`,
		runs: guarded("requirePrivate"),
	},
	{
		name: "destructured objects and nothing to destructure",
		source: `
function probe(n, cut, object, nullish) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    try { const { value } = i < cut ? object : nullish[i % 2]; total += value; }
    catch (error) { if (error instanceof TypeError) total--; }
  }
  return total;
}
export function run(mode, n) {
  const cut = mode === "miss" ? 0 : mode === "change" ? n / 2 : n;
  return probe(n, cut, { value: 3 }, [null, undefined]);
}`,
		runs: guarded("runtime.requireDestructurable"),
	},
];

const collectionPaths: ReadonlyArray<PathRow> = [
	...storedKinds.map(({ kind, stored, read }): PathRow => ({
		name: `dense array ${kind} reads and stores after converting an index to an accessor`,
		source: `
const cells = [{ n: 1 }, { n: 2 }];
function probe(n, cut, items, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change(items);
    items[0] = ${stored};
    total += ${read("items[0]")};
  }
  return total;
}
export function run(mode, n) {
  let value = 0, gets = 0, sets = 0;
  const items = [0];
  const change = (list) => Object.defineProperty(list, "0", {
    get() { gets++; return value + 3; },
    set(next) { sets++; value = next; },
  });
  return [probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, items, change), gets, sets];
}`,
		runs: [
			{ mode: "hit", calls: { getElement: noSlowPath, setElement: noSlowPath } },
			{ mode: "miss", calls: { getElement: everyTime, setElement: everyTime } },
			{ mode: "change", calls: { getElement: afterChange, setElement: afterChange } },
		],
	})),
	{
		name: "an Array opened for iteration before and after it has a property with a name",
		source: `
function probe(n, cut, list, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change(list);
    for (const item of list) total += item;
  }
  return total;
}
export function run(mode, n) {
  const change = (list) => { list.label = "marsh"; };
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, [3, 4], change);
}`,
		runs: guarded("openIterator"),
	},
	{
		name: "a Map taken apart by its loop, before and after it iterates in its own way",
		source: `
function probe(n, cut, map, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change(map);
    for (const [key, value] of map) total += key * 2 + value;
  }
  return total;
}
export function run(mode, n) {
  const change = (map) => { map[Symbol.iterator] = function* () { yield new Set([5, 6]); }; };
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, new Map([[1, 2], [3, 4]]), change);
}`,
		runs: guarded("destructure"),
	},
	{
		name: "leaving an iteration early, before and after its iterator can be closed",
		pack: "mutable",
		source: `
function probe(n, cut, list, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    for (const item of list) { total += item; break; }
  }
  return total;
}
export function run(mode, n) {
  let closed = 0;
  const prototype = Object.getPrototypeOf([][Symbol.iterator]());
  const change = () => { prototype.return = () => { closed++; return {}; }; };
  try {
    return [probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, [3, 4], change), closed];
  } finally {
    delete prototype.return;
  }
}`,
		runs: guarded("iteratorClose"),
	},
	{
		name: "instanceof before and after a class it extends tests in its own way",
		source: `
function probe(n, cut, values, target, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    if (values[i % 4] instanceof target) total++;
  }
  return total;
}
export function run(mode, n) {
  class Base {}
  class Derived extends Base {}
  const change = () =>
    Object.defineProperty(Base, Symbol.hasInstance, { value: (value) => value === 7 });
  const values = [new Derived(), new Base(), 7, null];
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, values, Derived, change);
}`,
		runs: guarded("instanceOf"),
	},
	{
		name: "instanceof a function whose prototype is replaced",
		source: `
function probe(n, value, target) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === n / 2) target.prototype = {};
    if (value instanceof target) total++;
  }
  return total;
}
export function run(mode, n) {
  function Old() {}
  return probe(n, new Old(), Old);
}`,
		runs: [{ mode: "change", calls: { instanceOf: noSlowPath } }],
	},
	{
		name: "an Array opened for iteration after its prototype iterates in another way",
		pack: "mutable",
		source: `
function probe(n, cut, list, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    for (const item of list) total += item;
  }
  return total;
}
export function run(mode, n) {
  const key = Symbol.iterator;
  const iterate = Object.getOwnPropertyDescriptor(Array.prototype, key);
  const change = () => { Array.prototype[key] = function* () { yield this.length * 100; }; };
  try {
    return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, [3, 4], change);
  } finally { Object.defineProperty(Array.prototype, key, iterate); }
}`,
		runs: guarded("openIterator"),
	},
	{
		name: "a cursor that a suspension of its loop outlives, next to one that none does",
		source: `
function* probe(n, list) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    for (const item of list) total += item;
    for (const item of list) total += yield item;
  }
  return total;
}
export function run(mode, n) {
  const values = probe(n, mode === "custom" ? new Set([3]) : [3]);
  let step = values.next();
  while (!step.done) step = values.next(step.value + 1);
  return step.value;
}`,
		runs: [
			{ mode: "array", calls: { getIterator: everyTime, openIterator: noSlowPath } },
			{ mode: "custom", calls: { getIterator: everyTime, openIterator: everyTime } },
		],
	},
	{
		name: "array iteration over present elements and holes",
		source: `
function probe(input, cut, change) {
  let total = 0, position = 0;
  for (const item of input) {
    if (position === cut) change(input, position + 1);
    total += item ?? 7;
    position++;
  }
  return total;
}
export function run(mode, n) {
  const input = Array.from({ length: n }, (_, i) => i % 23);
  const change = (list, first) => {
    for (let i = first; i < n; i++) delete list[i];
  };
  if (mode === "miss") change(input, 0);
  return probe(input, mode === "change" ? n / 2 - 1 : -1, change);
}`,
		runs: ["hit", "miss", "change"].map((mode) => ({
			mode,
			calls: { iteratorStep: noSlowPath },
		})),
	},
	...storedKinds.map(({ kind, stored, read }): PathRow => ({
		name: `${kind} push and pop on dense arrays and after shadowing both methods`,
		source: `
const cells = [{ n: 1 }, { n: 2 }];
function probe(n, cut, input, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change(input);
    total += input.push(${stored});
    total += ${read("input.pop()")};
  }
  return total;
}
export function run(mode, n) {
  const items = [1, 2, 3];
  items.push(4); items.pop();
  const change = (list) => {
    Object.defineProperty(list, "push", { value(value) { return -value; } });
    Object.defineProperty(list, "pop", { value() { return -1; } });
  };
  return [probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, items, change), items.join()];
}`,
		runs: [
			{ mode: "hit", calls: { callDispatched: noSlowPath, getNamed: noSlowPath } },
			// Each turn calls both of them.
			{ mode: "miss", calls: { callDispatched: [2 * iterations, 2 * iterations + 4] } },
			{ mode: "change", calls: { callDispatched: everyTime } },
		],
	})),
	...[
		{ text: "crane", needle: "c", label: "Latin-1" },
		{ text: "☕rain", needle: "☕", label: "two-byte" },
	].map(({ text, needle, label }): PathRow => ({
		name: `flat and indirect ${label} string code units`,
		source: `
function probe(n, cut, flat, other, key) {
  let matches = 0;
  for (let i = 0; i < n; i++) {
    const text = i < cut ? flat : other;
    if (text[key] === ${JSON.stringify(needle)}) matches++;
  }
  return matches;
}
export function run(mode, n) {
  const flat = ${JSON.stringify(text)};
  const first = ${label === "Latin-1" ? '"r"' : '"貝"'}.repeat(n);
  const other = first + "ran".repeat(n) + first;
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, flat, other,
    mode === "outside" ? -1 : 0);
}`,
		runs: [
			{
				mode: "hit",
				calls: {
					getElement: noSlowPath,
					codeUnit: noSlowPath,
					stringEqualsCodeUnit: noSlowPath,
				},
			},
			{ mode: "miss", calls: { codeUnit: untilFlat } },
			{ mode: "change", calls: { codeUnit: untilFlat } },
			{
				mode: "outside",
				calls: { getElement: everyTime, stringEqualsCodeUnit: noSlowPath },
			},
		],
	})),
	{
		name: "the string of a unit that was compared",
		source: `
function probe(n, text, key) {
  let last;
  for (let i = 0; i < n; i++) {
    const unit = text[key];
    if (unit !== "x") last = unit;
  }
  return last;
}
export function run(mode, n) { return probe(n, "crane", 0); }`,
		runs: [{ mode: "hit", calls: { getElement: noSlowPath, codeUnit: noSlowPath } }],
	},
	{
		name: "typed array loop proof with a fitting, short or detached view",
		source: `
function probe(view, n, cut, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change(view);
    view[i] = i + 37;
    total += view[i] ?? 9;
  }
  return total;
}
export function run(mode, n) {
  const length = mode === "short" ? n / 2 : n;
  const view = new Uint16Array(length);
  const detach = (target) => target.buffer.transfer();
  if (mode === "miss") detach(view);
  return probe(view, n, mode === "change" ? n / 2 : -1, detach);
}`,
		runs: [
			{ mode: "hit", calls: { getElement: noSlowPath, setElement: noSlowPath } },
			{ mode: "short", calls: { getElement: afterChange, setElement: afterChange } },
			{ mode: "change", calls: { getElement: afterChange, setElement: afterChange } },
			{ mode: "miss", calls: { getElement: everyTime, setElement: everyTime } },
		],
	},
];

const bindings: ReadonlyArray<PathRow> = [
	{
		name: "context slots in and out of the temporal dead zone",
		source: `
function probe(n, cut) {
  function probeRead() { return value; }
  function probeWrite(next) { value = next; }
  let reached = 0, readsRejected = 0, writesRejected = 0;
  for (let i = cut; i < n; i++) {
    try { probeRead(); } catch (error) { if (error instanceof ReferenceError) readsRejected++; }
    try { probeWrite(i); } catch (error) { if (error instanceof ReferenceError) writesRejected++; }
  }
  let value = 5;
  for (let i = 0; i < cut; i++) {
    reached += probeRead();
    probeWrite(i);
  }
  return [reached, value, readsRejected, writesRejected];
}
export function run(mode, n) {
  return probe(n, mode === "miss" ? 0 : mode === "initialize" ? n / 2 : n);
}`,
		runs: [
			{
				mode: "hit",
				calls: {
					"runtime.readContext": noSlowPath,
					"runtime.assignContext": noSlowPath,
					throwUninitialized: noSlowPath,
				},
			},
			{
				mode: "miss",
				calls: { throwUninitialized: [2 * iterations, 2 * iterations + warmup] },
			},
			{ mode: "initialize", calls: { throwUninitialized: everyTime } },
		],
	},
	{
		name: "captured slot updates survive collecting calls",
		source: `
function make(start) {
  let value = start;
  return function probeCapture(n, next) {
    let count = 0;
    for (let i = 0; i < n; i++) {
      const current = next(i);
      if (value !== current) count++;
      value = current;
    }
    return [count, value];
  };
}
export function run(mode, n) {
  const update = make(0);
  if (mode === "hit") return update(n, (i) => i);
  return update(n, (i) => mode === "change" && i < n / 2 ? i : { i });
}`,
		runs: [
			{
				mode: "hit",
				calls: { captureStore: noSlowPath, "runtime.assignContext": noSlowPath },
			},
			{
				mode: "stress",
				env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				calls: { captureStore: [iterations * 0.9, iterations] },
			},
			{
				mode: "change",
				env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				calls: { captureStore: [half * 0.9, half] },
			},
		],
	},
	...["rest", "arguments"].map((kind): PathRow => ({
		name: `fixed ${kind} reads from the vector and short calls`,
		source: `
function probeRead(first, ${kind === "rest" ? "...tail" : "second"}) {
  return ${kind === "rest" ? "tail" : "arguments"}[${kind === "rest" ? "1" : "2"}];
}
export function run(mode, n) {
  const many = [1, 2, 3], few = [1];
  let total = 0;
  for (let i = 0; i < n; i++) {
    const args = mode === "miss" || mode === "change" && i >= n / 2 ? few : many;
    total += Reflect.apply(probeRead, null, args) ?? 7;
  }
  return total;
}`,
		runs: guarded(kind === "rest" ? "array" : "runtime.argumentsObject"),
	})),
];

const calls: ReadonlyArray<PathRow> = [
	{
		name: "guarded method call after a known method is replaced",
		source: `
class Good {
  method(at) { return at * 2 + this.first; }
  constructor() { this.first = 19; }
}
const receiver = new Good();
function probe(n, cut, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    total += receiver.method(i);
  }
  return total;
}
export function run(mode, n) {
  const change = () => Object.defineProperty(Good.prototype, "method", {
    value(i) { return this.first - i; }
  });
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, change);
}`,
		runs: guarded("callDispatched"),
	},
	{
		name: "guarded method call after a builtin replaces a known method",
		source: `
class Good {
  method(at) { return at * 2 + this.first; }
  constructor() { this.first = 19; }
}
const receiver = new Good();
function probe(n, cut, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    total += receiver.method(i);
  }
  return total;
}
export function run(mode, n) {
  const change = () => Object.defineProperty(Good.prototype, "method", { value: Math.trunc });
  return probe(n, mode === "miss" ? 0 : n / 2, change);
}`,
		runs: guarded("callDispatched").filter(({ mode }) => mode !== "hit"),
	},
	{
		name: "direct calls to a private entry with mixed arguments",
		source: `
function probeMix(a, record, b, text) {
  return (a - b) * 2 - +record.touch() - +text.length;
}
function probe(n, record, text) {
  let total = 0;
  for (let i = 0; i < n; i++) total -= probeMix(i * 0.125 + 1, record, i / n, text);
  return total;
}
function adjust(a, b, record, text) { return probeMix(+a, record, +b, text) - 1; }
export function run(mode, n) {
  let gets = 0;
  const record = { get touch() { gets++; return () => 9; } };
  if (mode === "hit") return [probe(n, record, "cedar"), adjust(n, n / 2, record, "cedar"), gets];
  return [Reflect.apply(probeMix, null, { 0: 0.5, 1: record, 2: 0.25, 3: "cedar", length: 4 }), gets];
}`,
		runs: [
			{
				mode: "hit",
				calls: {
					// What the getter returns is called, and nothing else is dispatched.
					callDispatched: everyTime,
					"private.getNamed": everyTime,
					getNamed: noSlowPath,
				},
			},
			{
				mode: "public",
				calls: { "private.getNamed": noSlowPath, getNamed: [1, warmup] },
			},
		],
	},
	{
		name: "direct calls to a private entry with a boxed value as the third argument",
		source: `
function probeMix(record, a, text, b) {
  return (a - b) * 2 - +record.touch() - +text.length;
}
function probe(n, record, text) {
  let total = 0;
  for (let i = 0; i < n; i++) total -= probeMix(record, i * 0.125 + 1, text, i / n);
  return total;
}
function adjust(a, b, record, text) { return probeMix(record, +a, text, +b) - 1; }
export function run(mode, n) {
  let gets = 0;
  const record = { get touch() { gets++; return () => 9; } };
  if (mode === "hit") return [probe(n, record, "cedar"), adjust(n, n / 2, record, "cedar"), gets];
  return [Reflect.apply(probeMix, null, { 0: record, 1: 0.5, 2: "cedar", 3: 0.25, length: 4 }), gets];
}`,
		runs: [
			{
				mode: "hit",
				calls: {
					// What the getter returns is called, and nothing else is dispatched.
					callDispatched: everyTime,
					"private.getNamed": everyTime,
					getNamed: noSlowPath,
				},
			},
			{
				mode: "public",
				calls: { "private.getNamed": noSlowPath, getNamed: [1, warmup] },
			},
		],
	},
	...["sort", "reduce", "indexed reduce"].map((kind): PathRow => ({
		name: `C numeric and boxed callback for ${kind}`,
		source: `
let gets = 0;
const observer = { get reading() { gets++; return 0; } };
function probeCallback(a, b${kind === "indexed reduce" ? ", at" : ""}) {
  observer.reading;
  ${kind === "sort" ? "" : "if (b === -17) throw 17;"}
  return ${kind === "sort" ? "a - b" : kind === "reduce" ? "a - -b" : "a - -b - at * 0.125"};
}
export function run(mode, n) {
  const items = [];
  for (let i = 0; i < n; i++) {
    const value = mode === "throw" && i === n / 2 ? -17 : n - i;
    const boxed = mode === "miss" || mode === "change" && i >= n / 2;
    items.push(boxed ? { valueOf() { return value; } } : value);
  }
  try {
    ${
			kind === "sort"
				? "items.sort(probeCallback); return items.map(Number);"
				: 'const result = mode === "right" ? items.reduceRight(probeCallback, 0) : items.reduce(probeCallback, 0); return [result, gets];'
		}
  } catch (error) {
    return [error, ${kind === "sort" ? "true" : "gets"}];
  }
}`,
		runs:
			kind === "sort"
				? [
						{
							mode: "hit",
							calls: {
								"private.getFixed": [1, Infinity],
								getFixed: noSlowPath,
							},
						},
						{
							mode: "miss",
							calls: {
								"private.getFixed": noSlowPath,
								getFixed: [1, Infinity],
							},
						},
						{
							mode: "change",
							calls: {
								"private.getFixed": [half - 1, half + warmup],
								getFixed: [half, iterations],
							},
						},
					]
				: [
						{
							mode: "hit",
							calls: { "private.getFixed": everyTime, getFixed: noSlowPath },
						},
						{
							mode: "right",
							calls: { "private.getFixed": everyTime, getFixed: noSlowPath },
						},
						{
							mode: "miss",
							calls: { "private.getFixed": noSlowPath, getFixed: everyTime },
						},
						{
							mode: "change",
							calls: { "private.getFixed": afterChange, getFixed: afterChange },
						},
						{
							mode: "throw",
							calls: {
								"private.getFixed": [half, half + warmup],
								"private.throw": [1, 1],
								getFixed: noSlowPath,
							},
						},
					],
	})),
];

const pollEnvironment = { MAL_INLINE_TEST_REQUEST_POLL: "1", MAL_GC_VERIFY: "1" };
const stackPaths: ReadonlyArray<PathRow> = [
	...["entry", "loop", "call-free loop", "return"].map((kind): PathRow => ({
		name: `a pending safepoint at the ${kind} poll`,
		source: `
${
	kind === "entry"
		? `
function probeEntry(n) {
  const a = n * 0.125, b = 2 * a - n, c = n * b, d = c - a;
  return a * d - n + c / (n - a) + b * c;
}
function probeRequest(n, marker) {
  const note = marker.note;
  return probeEntry(n) + note;
}`
		: kind === "loop"
			? `
function probeRequest(n, marker) {
  let scaled = n * 0.25 + 0.5;
  for (let i = 0; i < n; i++) {
    scaled = scaled * 1.0001 + i;
    if (i === 17) scaled += +marker.note;
  }
  return scaled;
}`
			: kind === "call-free loop"
				? `
function probeRequest(n, marker) {
  let scaled = +marker.note * 0.25 + 0.5;
  for (let i = 0; i < 1500; i++) scaled = scaled * 1.0001 + i;
  return scaled + n;
}`
				: `
function probeRequest(n, marker, prepare) {
  if (prepare(n)) return "note " + marker.note;
  return n;
}`
}
export function run(mode, n) {
  const note = 7;
  const marker = { get note() { return note; } };
  return ${kind === "return" ? "Reflect.apply(probeRequest, null, [n, marker, (value) => value]);" : "probeRequest(n, marker);"}
}`,
		runs: [
			{ mode: "clear", calls: { enter: [0, 0], loopBoundary: [0, 0], leave: [0, 0] } },
			{
				mode: "pending",
				env: pollEnvironment,
				calls: {
					[kind === "return" ? "leave" : kind === "entry" ? "enter" : "loopBoundary"]: [
						1,
						warmup,
					],
				},
			},
		],
	})),
	...([undefined, true] as const).map((preciseRoots): PathRow => ({
		name: `throwing named misses and ${preciseRoots ? "precise" : "conservative"} roots`,
		...(preciseRoots ? { pack: "precise" as const } : {}),
		source: `
function probeRead(receiver, i) {
  const kept = { label: "crane", numbers: [1, 2, 3, i] };
  const first = receiver.a + receiver.b + receiver.c;
  const second = receiver.d + receiver.e + receiver.f;
  return [first + second, kept];
}
function probe(n, receiver) {
  let total = 0, caught = 0, last;
  for (let i = 0; i < n; i++) {
    try {
      const [sum, kept] = probeRead(receiver, i);
      total += sum + kept.numbers[3];
      last = kept;
    } catch (error) { if (error === "broken") caught++; }
  }
  return [total, caught, last];
}
export function run(mode, n) {
  let reads = 0;
  const receiver = mode === "hit" ? { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }
    : new Proxy({}, { get(_, key) {
        reads++;
        if (mode === "throw" && key === "d") throw "broken";
        const garbage = { key, values: [17, 19, 23] };
        return garbage.key.charCodeAt(0) + garbage.values[1];
      } });
  return [probe(n, receiver), reads];
}`,
		runs: [
			{ mode: "hit", calls: { getNamed: [0, warmup + 6] } },
			{ mode: "miss", calls: { getNamed: [6 * iterations, 6 * iterations + warmup] } },
			{
				mode: "throw",
				env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1", MAL_GC_AT_EXIT: "1" },
				calls: { getNamed: [4 * iterations, 4 * iterations + warmup], catch: everyTime },
			},
		],
	})),
	{
		name: "await and rejected resumes preserve live values",
		source: `
async function probe(n, reject) {
  const kept = { values: [17, 19, 23] };
  let total = 0;
  for (let i = 0; i < n; i++) {
    try {
      total += await (reject && i % 2 === 0 ? Promise.reject(i) : i) + kept.values[1];
    } catch (error) { total -= error; }
  }
  return [total, kept];
}
export function run(mode, n) { return probe(n, mode === "reject"); }`,
		runs: [
			{
				mode: "resolve",
				calls: { await: everyTime, resume: noSlowPath, catch: noSlowPath },
			},
			{
				mode: "reject",
				calls: { await: everyTime, resume: noSlowPath, catch: afterChange },
			},
		],
	},
	{
		name: "generator yield, throw into a suspended frame and completion",
		source: `
function* probe(n) {
  const kept = { values: [17, 19, 23] };
  for (let i = 0; i < n; i++) {
    try { yield kept.values[1] + i; }
    catch (error) { yield error; }
  }
  return kept;
}
export function run(mode, n) {
  const iterator = probe(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    total += iterator.next().value;
    if (mode === "throw" && i === n / 2) total += iterator.throw(47).value;
  }
  return [total, iterator.next()];
}`,
		runs: [
			{
				mode: "resume",
				calls: {
					await: [1, 1],
					yield: everyTime,
					resume: noSlowPath,
					generatorComplete: [1, 1],
					catch: noSlowPath,
				},
			},
			{
				mode: "throw",
				calls: {
					await: [1, 1],
					yield: [iterations + 1, iterations + warmup],
					resume: noSlowPath,
					generatorComplete: [1, 1],
				},
			},
		],
	},
];

/**
 * A method that a built-in object inherits. What changes halfway has to be seen at the
 * first call after it.
 */
function inheritedMethod(
	kind: string,
	make: string,
	name: string,
	call: string,
): PathRow {
	return {
		name: `a method that ${kind} inherits`,
		source: `
function probe(n, cut, all, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    const one = all[i & 1];
    total += Number(one.${name}(${call}));
  }
  return total;
}
const make = ${make};
export function run(mode, n) {
  const all = [make(0), make(1)];
  const other = { ${name}() { return 3; } };
  let gets = 0;
  const changes = {
    hit() {},
    own() { all[1].${name} = () => 5; },
    getter() { Object.defineProperty(all[1], "${name}", { get() { gets++; return () => 7; } }); },
    prototype() { for (const one of all) Object.setPrototypeOf(one, other); },
    dictionary() {
      for (const one of all) {
        for (let i = 0; i < 100; i++) one["k" + i] = i;
        delete one.k5;
      }
      all[1].${name} = () => 9;
    },
  };
  return [probe(n, n / 2, all, changes[mode]), gets];
}`,
		runs: [
			{ mode: "hit", calls: { getNamed: noSlowPath } },
			{ mode: "own", calls: {} },
			{ mode: "getter", calls: {} },
			{ mode: "prototype", calls: { getNamed: [1, 2 * warmup] } },
			{ mode: "dictionary", calls: {} },
		],
	};
}

/** The pack finds and calls them, also on an object with methods of its own. */
const collectionMethods: ReadonlyArray<PathRow> = [
	["at once", "key"],
	["after another read", "step.key"],
].map(([when, key]) => ({
	name: `methods of a Map and a Set that are called ${when}`,
	source: `
function probeMap(on, key, step) {
  on.set(${key}, 1);
  return (on.has(${key}) ? 1 : 0) + on.get(${key}) + (on.delete(${key}) ? 1 : 0);
}
function probeSet(on, key, step) {
  on.add(${key});
  return (on.has(${key}) ? 1 : 0) + (on.delete(${key}) ? 1 : 0);
}
export function run(mode, n) {
  const map = new Map(), set = new Set();
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (mode === "change" && i === n / 2)
      for (const one of [map, set])
        for (const name of ["get", "has", "set", "add", "delete"]) one[name] = () => 3;
    const step = { key: i };
    total += probeMap(map, i, step) + probeSet(set, i, step);
  }
  return [total, map.size, set.size];
}`,
	runs: ["hit", "change"].map((mode) => ({
		mode,
		calls: { callDispatched: noSlowPath, getNamed: [0, 2 * warmup] },
	})),
}));

const builtinMethods: ReadonlyArray<PathRow> = [
	...collectionMethods,
	inheritedMethod("a Map", "(at) => new Map([[at, 1]])", "has", "i & 3"),
	inheritedMethod("a Set", "(at) => new Set([at])", "delete", "i & 3"),
	inheritedMethod("an Array", "(at) => [at, 2]", "indexOf", "i & 3"),
	inheritedMethod("a RegExp", "(at) => (at === 0 ? /a/ : /b/)", "test", '"ab"[i & 1]'),
	inheritedMethod("a function", "(at) => () => at", "call", "undefined"),
	{
		name: "methods of a RegExp that the calls of them read",
		source: `
function probe(pattern, text) {
  return (pattern.test(text) ? 1 : 0) + (pattern.exec(text) === null ? 0 : 1);
}
export function run(mode, n) {
  const pattern = /b+/;
  let gets = 0;
  const changes = {
    hit() {},
    own() { pattern.test = pattern.exec = () => 1; },
    getter() {
      for (const name of ["test", "exec"])
        Object.defineProperty(pattern, name, { get() { gets++; return () => 1; } });
    },
    prototype() { Object.setPrototypeOf(pattern, { test: () => 1, exec: () => null }); },
  };
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === n / 2) changes[mode]();
    total += probe(pattern, i & 1 ? "abc" : "acc");
  }
  return [total, gets];
}`,
		runs: ["hit", "own", "getter", "prototype"].map((mode) => ({
			mode,
			calls: {
				getNamed: noSlowPath,
				regexpExec: everyTime,
				regexpExecCall: noSlowPath,
				regexpTest: everyTime,
				regexpTestCall: noSlowPath,
			},
		})),
	},
	{
		name: "method names that built-in objects can have as their own",
		source: `
function probeCall(object) { try { return object.call(null); } catch (error) { return error.name; } }
function probeApply(object) { try { return object.apply(null, []); } catch (error) { return error.name; } }
function probeTest(object) { try { return object.test("a"); } catch (error) { return error.name; } }
function probeExec(object) { try { return String(object.exec("a")); } catch (error) { return error.name; } }
function probeLength(object) { try { return object.length(); } catch (error) { return error.name; } }
function probeIndex(object) { try { return object.lastIndex(); } catch (error) { return error.name; } }
function probePrototype(object) { try { return object.prototype(); } catch (error) { return error.name; } }
function probeInfinity(object) { try { return object.Infinity(); } catch (error) { return error.name; } }
function probeHas(object) { try { return object.has(1); } catch (error) { return error.name; } }
const probes = [probeCall, probeApply, probeTest, probeExec, probeLength, probeIndex, probePrototype, probeInfinity, probeHas];
const names = ["call", "apply", "test", "exec", "length", "lastIndex", "prototype", "Infinity", "has"];
const methods = (from) => Object.fromEntries(names.map((name) => [name, () => from + name]));
const crowd = (object) => {
  for (let i = 0; i < 100; i++) object["k" + i] = i;
  delete object.k5;
  return object;
};
const over = (Base) => { class Over extends Base {} ; for (const name of names) if (name !== "prototype") Object.defineProperty(Over.prototype, name, { value: () => Base.name + name, configurable: true }); return Over; };
export function run(mode, n) {
  const bases = [Array, Map, Set, RegExp, String, Uint8Array, Function, Object].map(over);
  const receivers = bases.flatMap((Base) => {
    const plain = Object.create(Base.prototype);
    const made = Base === bases[6] ? plain : new Base(...(Base === bases[3] ? ["a"] : []));
    const twin = Object.setPrototypeOf(() => 2, Base.prototype);
    const lone = crowd(Object.create(Base.prototype));
    const owner = crowd(Object.setPrototypeOf(/a/, Base.prototype));
    for (const name of ["call", "test", "has"]) Object.defineProperty(owner, name, { value: () => "own " + name });
    return [plain, made, twin, made, plain, lone, owner, lone];
  });
  receivers.push(
    () => 1, function () { return arguments.length; }, async () => 1, class { static call() { return 4; } },
    Math.max, Math.max.bind(null, 1), Object.setPrototypeOf(() => 3, methods("own ")), new Map([[1, 1]]), new Set([1]),
    /a/, /a/g, Object.assign(/a/, { extra: 1 }), Object.assign(/b/, { test: () => "own", exec: () => "own" }),
    Object.assign(() => 5, { call: () => "own", apply: () => "own" }), methods("plain "), Object.create(methods("up ")),
    new Proxy(() => 6, {}), new Proxy({}, { get: (_, name) => () => "trap " + String(name) }), (() => { return arguments; })(),
    new String("abc"), "abc", 5, null,
  );
  const seen = [];
  for (let round = 0; round < 3; round++)
    for (const probe of probes) for (const one of receivers) {
      const result = probe(one);
      seen.push(typeof result === "object" || typeof result === "function" ? typeof result : result);
    }
  return seen;
}`,
		runs: [{ mode: "read", calls: {} }],
	},
];

const prototypePaths: ReadonlyArray<PathRow> = [
	{
		name: "inherited Array method after a custom prototype changes",
		source: `
function probe(n, cut, list, expected, change) {
  let hits = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    if (list.pop === expected) hits++;
  }
  return hits;
}
export function run(mode, n) {
  const list = [13];
  const proto = { pop() { return 11; } };
  Object.setPrototypeOf(list, proto);
  const expected = proto.pop;
  let gets = 0;
  const change = () => Object.defineProperty(proto, "pop", {
    get() { gets++; return () => 17; },
  });
  const result = probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1,
    list, expected, change);
  return [result, gets];
}`,
		runs: guarded("getNamed"),
	},
	{
		name: "watched Array method after its intrinsic prototype changes",
		pack: "mutable",
		source: `
function probe(n, cut, list, expected, change) {
  let hits = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    if (list.pop === expected) hits++;
  }
  return hits;
}
export function run(mode, n) {
  const list = [13];
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "pop");
  const expected = descriptor.value;
  let gets = 0;
  const change = () => Object.defineProperty(Array.prototype, "pop", {
    get() { gets++; return () => 17; },
  });
  let result;
  try {
    result = probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1,
      list, expected, change);
  } finally { Object.defineProperty(Array.prototype, "pop", descriptor); }
  return [result, gets];
}`,
		runs: guarded("getNamed"),
	},
	{
		name: "one site with receivers of every kind",
		source: `
function probeRead(object) { try { return object.x; } catch (error) { return error.name; } }
function probeStore(object, value) {
  try { object.x = value; return object.x; } catch (error) { return error.name; }
}
function probeRename(target, name) { try { target.name = name; } catch (error) { return error.name; } }
function probeName(target) { return target.name; }
function probeCall(object) { return object.answer(); }
function probeMethod(object, value) { object.answer = value; }
class Hidden { #x = 5; get x() { return this.#x; } }
class One { answer() { return 1; } }
class Two { answer() { return 2; } }
export function run(mode, n) {
  const withX = (target) => { target.x = 7; return target; };
  const receivers = [
    { x: 1 }, class { static x = 2; }, withX([]), withX(new Map()), withX(/a/),
    withX(function () { return arguments; }(1)), withX(() => 0), withX(Math.max.bind(null)),
    Object.freeze({ x: 3 }), Object.create({ x: 4 }), Object.create({ get x() { return 5; } }),
    new Proxy({ x: 6 }, {}), new Hidden(), class extends (class { static x = 8; }) {},
    "s", 5, null, undefined, Symbol("q"), Object.assign(Object.create(null), { x: 9 }),
  ];
  const seen = [];
  for (let i = 0; i < 6; i++) {
    seen.push(receivers.map((object) => probeRead(object)));
    if (mode === "write") seen.push(receivers.map((object, at) => probeStore(object, at + i)));
  }
  // Instances of both classes have the same shape, and so have a prototype and its twins.
  const answers = [new One(), new Two(), { answer: () => 3 }, Object.create({ answer: () => 4 })];
  const called = [0, 0, 1, 1, 2, 2, 3, 3, 0, 1].map((at) => probeCall(answers[at]));
  // Every use of a site goes through one call, since each inlined copy has a site of its own.
  const parent = { answer: () => 5 };
  const child = Object.create(parent);
  for (let i = 0; i < 40; i++) {
    called.push(probeCall(child));
    probeMethod(i === 30 ? parent : { answer: null }, () => 6);
  }
  // Closures share the read-only name of their definition until one gets its own.
  const make = () => function shared() {};
  const named = Array.from({ length: 12 }, (_, at) =>
    at === 10 ? make() : Object.defineProperty(make(), "name", { writable: true }));
  const renamed = named.map((target, at) => probeRename(target, "own" + at));
  return [seen, called, renamed, [...named, make()].map(probeName)];
}`,
		runs: [
			{ mode: "read", calls: {} },
			{ mode: "write", calls: {} },
		],
	},
	{
		name: "a stream state that shares the shape of plain objects",
		source: `
import { Readable } from "node:stream";
const state = () => new Readable({ read() {} })._readableState;
const others = Reflect.ownKeys(state()).filter((key) => key !== "pipes");
function strip(target) { for (const key of others) delete target[key]; return target; }
export function run(mode, n) {
  const seen = [];
  for (let i = 0; i < n; i++) {
    const value = (i % 10 === 9 ? strip(state()) : { pipes: [i] }).pipes;
    if (i % 10 === 9) seen.push(typeof value, Array.isArray(value), value.length);
  }
  return seen;
}`,
		runs: [{ mode: "read", calls: {} }],
	},
	{
		name: "a method two prototypes up, behind a Proxy or after it becomes an accessor",
		source: `
class Base { answer(at) { return 19 + at; } }
class Middle extends Base {}
class Leaf extends Middle {}
function probe(n, cut, receiver, change) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    total += receiver.answer(i);
  }
  return total;
}
export function run(mode, n) {
  let gets = 0;
  const receiver = mode === "miss" ? new Proxy(new Leaf(), {}) : new Leaf();
  const change = () => Object.defineProperty(Middle.prototype, "answer", {
    get() { gets++; return (at) => at; },
  });
  return [probe(n, mode === "change" ? n / 2 : -1, receiver, change), gets];
}`,
		runs: guarded("getNamed"),
	},
	{
		name: "a built-in function's member after it becomes an accessor",
		pack: "mutable",
		source: `
function probe(n, cut, expected, change) {
  let hits = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    if (Array.isArray === expected) hits++;
  }
  return hits;
}
export function run(mode, n) {
  const descriptor = Object.getOwnPropertyDescriptor(Array, "isArray");
  let gets = 0;
  const change = () => Object.defineProperty(Array, "isArray", {
    get() { gets++; return () => 17; },
  });
  let result;
  try { result = probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1,
    descriptor.value, change); }
  finally { Object.defineProperty(Array, "isArray", descriptor); }
  return [result, gets];
}`,
		runs: guarded("getFixed"),
	},
	{
		name: "watched Math member after its value becomes an accessor",
		pack: "mutable",
		source: `
function probe(n, cut, expected, change) {
  let hits = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    if (Math.max === expected) hits++;
  }
  return hits;
}
export function run(mode, n) {
  const descriptor = Object.getOwnPropertyDescriptor(Math, "max");
  let gets = 0;
  const change = () => Object.defineProperty(Math, "max", {
    get() { gets++; return () => 17; },
  });
  let result;
  try { result = probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1,
    descriptor.value, change); }
  finally { Object.defineProperty(Math, "max", descriptor); }
  return [result, gets];
}`,
		runs: guarded("getFixed"),
	},
	{
		name: "Math falls back after watched primordials change",
		pack: "mutable",
		source: `
function probe(n, cut, change) {
  const totals = [0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    const x = i * 0.125 + 0.5;
    ${mathNames.map((name, index) => `totals[${index}] += Math.${name}(x${name === "min" || name === "max" ? ", 0.5" : ""});`).join("\n    ")}
  }
  return totals;
}
export function run(mode, n) {
  const names = ${JSON.stringify(mathNames)};
  const original = names.map((name) => Math[name]);
  const change = () => {
    for (let i = 0; i < names.length; i++) Math[names[i]] = (value) => value + i;
  };
  try { return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : -1, change); }
  finally { for (let i = 0; i < names.length; i++) Math[names[i]] = original[i]; }
}`,
		runs: [
			{
				mode: "hit",
				calls: { callMethod: noSlowPath, global: noSlowPath, getNamed: noSlowPath },
			},
			{
				mode: "miss",
				calls: {
					callMethod: [
						mathNames.length * iterations,
						mathNames.length * iterations + warmup,
					],
				},
			},
			{
				mode: "change",
				calls: {
					callMethod: [mathNames.length * half, mathNames.length * half + warmup],
				},
			},
		],
	},
];

const numericEdges: ReadonlyArray<PathRow> = [
	arithmetic(
		"division with signed zeros, infinities and zero divisors",
		"x / c",
		`[
		mode === "negative-zero" ? -0 : mode === "infinite" ? Infinity : 17,
		null, mode === "zero-divisor" ? -0 : 2, 8.5
	]`,
		["negative-zero", "infinite", "zero-divisor", "int32"].map((mode) => ({
			mode,
			calls: { binary: noSlowPath },
		})),
	),
	arithmetic(
		"remainder by a power of two preserves a negative zero",
		"x % 8",
		"[-16, 1, 0, 0]",
		[{ mode: "hit", calls: { binary: noSlowPath } }],
	),
	arithmetic(
		"remainder with minimum int32 and int64 dividends",
		"x % c",
		`[
		mode === "int32" ? -(2 ** 31) : -(2 ** 63), 0, mode === "other" ? 9 : -1, 0
	]`,
		["int32", "int64", "other"].map((mode) => ({ mode, calls: { binary: noSlowPath } })),
	),
	arithmetic(
		"remainder exits for nonintegral and out-of-range Numbers",
		"x % c",
		`[
		mode === "range" ? 2 ** 63 : 15, 15.5, 7, 1
	]`,
		[
			{ mode: "change", calls: { binary: afterChange } },
			{ mode: "range", calls: { binary: everyTime } },
		],
	),
	{
		name: "ToInt32 wraps Numbers across both conversion ranges",
		source: `
function probe(n, values, coerce) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    const value = values[i & 15];
    total = (total * 31) ^ ((i < coerce ? value : String(value)) | 0);
  }
  return total;
}
export function run(mode, n) {
  const values = [0, -0, -1.5, 2 ** 31, 2 ** 32 - 1, -(2 ** 32) - 9,
    (2 ** 63) + 2048, -(2 ** 63) - 2048, 2 ** 72, -(2 ** 72), NaN,
    Infinity, -Infinity, 4294967297.25, 2 ** 53, -3.25];
  return probe(n, values, mode === "miss" ? 0 : mode === "change" ? n / 2 : n);
}`,
		runs: guarded("binary"),
	},
	{
		name: "truthiness with numeric, immediate and boxed inputs",
		source: `
function probe(n, cut, values, other) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    const value = (i < cut ? values : other)[i & 7];
    if (value) total += (i & 7) + 1;
  }
  return total;
}
export function run(mode, n) {
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n,
    [2, -0, 0, NaN, 0.125, true, undefined, null],
    ["", "crane", 0n, -7n, Symbol.iterator, {}, false, probe]);
}`,
		runs: [
			{ mode: "hit", calls: {} },
			{ mode: "change", calls: {} },
		],
	},
	{
		name: "live int32, double and boxed values across arithmetic exits",
		source: `
function probe(n, cut, start, other) {
  let value = start | 0, integer = 77, double = 0.5;
  const kept = { label: "crane", numbers: [1, 2, 3] };
  let before;
  for (let i = 0; i < n; i++) {
    if (i === cut) before = value;
    value += i < cut ? 3 : other;
    integer = (integer + i * 31) | 0;
    double = double * 1.0001 + i / n;
  }
  return [before, value, integer, double, kept];
}
export function run(mode, n) {
  const start = mode === "small" ? 11 : 2147483500;
  return probe(n, mode === "boxed" ? n / 2 : n, start, "x");
}`,
		runs: [
			{ mode: "small", calls: { binary: noSlowPath } },
			{ mode: "overflow", calls: { binary: noSlowPath } },
			{ mode: "boxed", calls: { binary: afterChange } },
		],
	},
];

/** One value or more for each answer of `typeof`, and Proxies that differ in what they wrap. */
const anyKind = `
const revoked = Proxy.revocable(() => 1, {});
revoked.revoke();
const anyKind = {
  undefined: [undefined], object: [null, {}, [1], /x/, new Map(), new Proxy({}, {}), Object.create(null)],
  boolean: [true, false], number: [1, -0, 2.5, NaN, -Infinity], string: ["", "one", "tw" + String("o")],
  symbol: [Symbol("s"), Symbol.iterator], bigint: [0n, 2n ** 70n],
  function: [() => 1, class {}, Math.max, function () {}.bind(), new Proxy(class {}, {}), revoked.proxy],
};`;

/** Asks a question about each of the values that \`all\` gives, as a branch and as a value. */
const asking = (condition: string, opposite: string, all: string) => `
function probe(n, x) {
  let yes = 0, no = 0, last;
  for (let i = 0; i < n; i++) {
    if (${condition}) yes++;
    if (${opposite}) no++;
    last = [${condition}, ${opposite}];
  }
  return [yes, no, last];
}
export function run(mode, n) {
  const all = ${all};
  return all.map((x) => probe(n / all.length, x));
}`;

/** Calls that the compiler settles because nothing can replace the function. */
const settled: ReadonlyArray<PathRow> = [
	{
		name: "Array.isArray",
		source: asking(
			"Array.isArray(x)",
			"!Array.isArray(x)",
			`({
    hit: [[], [1], new (class extends Array {})(), {}, null, undefined, 1, "text", () => 1, new Map()],
    miss: [new Proxy([], {}), new Proxy({}, {})],
  })[mode]`,
		),
		runs: [
			{ mode: "hit", calls: { builtin: [0, 0], callDispatched: noSlowPath } },
			{ mode: "miss", calls: { builtin: [iterations, 4 * iterations] } },
		],
	},
	...["isInteger", "isFinite", "isNaN"].map((name): PathRow => ({
		name: `Number.${name}`,
		source: asking(
			`Number.${name}(x)`,
			`!Number.${name}(x)`,
			`Object.values(anyKind).flat()`,
		).replace(/^/, anyKind),
		runs: [{ mode: "hit", calls: { builtin: noSlowPath, callDispatched: noSlowPath } }],
	})),
	{
		name: "Boolean",
		source: asking("Boolean(x)", "!Boolean(x)", "Object.values(anyKind).flat()").replace(
			/^/,
			anyKind,
		),
		runs: [{ mode: "hit", calls: { builtin: noSlowPath, callDispatched: noSlowPath } }],
	},
	{
		name: "String",
		source: `
function probe(n, cut, text, other) {
  let total = 0;
  for (let i = 0; i < n; i++) total += String(i < cut ? text : other).length;
  return total;
}
export function run(mode, n) {
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, "abc", Symbol("s"));
}`,
		runs: guarded("builtin"),
	},
	{
		name: "a unit of a string",
		source: `
function probe(n, cut, text, other) {
  let total = 0;
  for (let i = 0; i < n; i++) total += (i < cut ? text : other).charCodeAt(i % 3);
  return total;
}
export function run(mode, n) {
  const other = { charCodeAt: (at) => at };
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, "a\u20acb", other);
}`,
		runs: guarded("stringCharCodeAtCall"),
	},
	{
		name: "a unit of a slice",
		source: `
function probe(n, cut, text, other) {
  let total = 0;
  for (let i = 0; i < n; i++) total += (i < cut ? text : other).charCodeAt(i % 3);
  return total;
}
export function run(mode, n) {
  const slice = "the lantern coast at noon".slice(4, 17);
  const rope = "ab".repeat(n) + "cd".repeat(n);
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, slice, rope);
}`,
		runs: [
			{ mode: "hit", calls: { codeUnit: noSlowPath } },
			{ mode: "miss", calls: { codeUnit: untilFlat } },
			{ mode: "change", calls: { codeUnit: untilFlat } },
		],
	},
	{
		name: "a method of a string",
		source: `
function probe(n, cut, text, other) {
  let total = 0;
  for (let i = 0; i < n; i++) if ((i < cut ? text : other).includes("b")) total++;
  return total;
}
export function run(mode, n) {
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, "abc", ["b"]);
}`,
		runs: guarded("callDispatched"),
	},
	{
		name: "a rest array that is only applied",
		source: `
const kept = [];
const probeApply = (f, receiver, ...rest) => f.apply(receiver, rest);
const probeKeep = (f, receiver, ...rest) => (kept[0] = rest, f.apply(receiver, rest));
export function run(mode, n) {
  const own = () => 0;
  own.apply = (receiver, list) => list.length;
  let total = 0;
  for (let i = 0; i < n; i++)
    total += (mode === "kept" ? probeKeep : probeApply)(mode === "own" ? own : Math.max, null, i, 5);
  return total;
}`,
		runs: [
			{ mode: "hit", calls: { array: [0, 0], applyRest: everyTime } },
			{ mode: "own", calls: { array: [0, 0], applyRest: everyTime } },
			{ mode: "kept", calls: { array: everyTime, applyRest: [0, 0] } },
		],
	},
	{
		name: "a rest array that is only passed on",
		source: `
const kept = [];
class Base { constructor(first, second) { this.sum = first + second; } }
const probeCall = (f, ...rest) => f(...rest);
const probeLead = (f, ...rest) => f(1, ...rest);
const probeNew = (Class, ...rest) => new Class(...rest).sum;
const probeKeep = (f, ...rest) => (kept[0] = rest, f(...rest));
const probeDerive = () => class extends Base {};
const probeSuper = () => class extends Base { constructor(...rest) { super(...rest); } };
export function run(mode, n) {
  const pass = { lead: probeLead, new: probeNew, default: probeNew, super: probeNew, kept: probeKeep }[mode] ?? probeCall;
  const callee = { new: Base, default: probeDerive(), super: probeSuper() }[mode] ?? Math.max;
  let total = 0;
  for (let i = 0; i < n; i++) total += pass(callee, i, 5);
  return total;
}`,
		runs: [
			...["hit", "lead"].map((mode) => ({
				mode,
				calls: { array: [0, 0], spread: [0, 0], spreadRest: everyTime } as const,
			})),
			...["new", "default", "super"].map((mode) => ({
				mode,
				calls: { array: [0, 0], spread: [0, 0], spreadRest: untilLearned } as const,
			})),
			{
				mode: "kept",
				calls: { array: everyTime, spread: everyTime, spreadRest: [0, 0] },
			},
		],
	},
	{
		name: "a rest array that is passed on once Arrays iterate in another way",
		pack: "mutable",
		source: `
class Base { constructor(...all) { this.all = all; } }
class Derived extends Base {}
class Passing extends Base { constructor(...rest) { super(...rest); this.count = rest.length; } }
const probeCall = (f, ...rest) => [f(...rest), f("lead", ...rest), rest.length, rest[0]];
const probeNew = (Class, ...rest) => [new Class(...rest), rest.at(-1)];
export function run(mode, n) {
  const list = (...all) => all.join();
  const iterate = Array.prototype[Symbol.iterator];
  if (mode === "reversed") Array.prototype[Symbol.iterator] = function* () { for (let i = this.length; i-- > 0;) yield this[i]; };
  try {
    return [probeCall(list, 1, 2, 3), probeNew(Base, 1, 2), probeNew(Derived, 3, 4), probeNew(Passing, 5, 6)];
  } finally { Array.prototype[Symbol.iterator] = iterate; }
}`,
		runs: [
			{ mode: "hit", calls: { spread: [3, 3] } },
			{ mode: "reversed", calls: {} },
		],
	},
];

const kinds: ReadonlyArray<PathRow> = [
	"undefined",
	"object",
	"boolean",
	"number",
	"string",
	"symbol",
	"bigint",
	"function",
].map((answer) => ({
	name: `whether typeof gives "${answer}"`,
	source:
		anyKind +
		asking(
			`typeof x === "${answer}"`,
			`"${answer}" != typeof x`,
			`[...anyKind.${answer}, ...Object.values(anyKind).flat()].slice(0, n)`,
		),
	runs: [{ mode: "any value", calls: { typeof: [0, 0], strictEquals: [0, 0] } }],
}));

const literals: ReadonlyArray<PathRow> = [
	{
		name: "typeof of what a caller passes",
		source: `
const isObject = (x) => (typeof x === "object" ? 1 : 2);
const isOther = (x) => (typeof x !== "string" ? 1 : 2);
const probeNull = () => isObject(null);
const probeText = () => isOther("text");
export function run() { return [probeNull(), probeText()]; }`,
		runs: [{ mode: "constant", calls: { typeof: [0, 0] } }],
	},
	{
		name: "equality with a string literal",
		source: `
const spelled = (text) => (text + "\\u20ac").slice(0, -1);
${asking(
	'x === "Identifier"',
	'"Identifier" !== x',
	`({
    shared: ["Identifier", "Literal", Object.keys({ Identifier: 1 })[0], Object.keys({ Identifies: 1 })[0]],
    other: [1, 2.5, null, undefined, true, { length: 10 }, ["Identifier"], new String("Identifier"), Symbol("Identifier"), 1n],
    built: [spelled("Identifier"), spelled("Identifies"), "Ident" + spelled("ifier"), spelled("Ident")],
  })[mode]`,
)}`,
		runs: [
			{ mode: "shared", calls: { strictEquals: [0, 0] } },
			{ mode: "other", calls: { strictEquals: [0, 0] } },
			{ mode: "built", calls: { strictEquals: [iterations, 4 * iterations] } },
		],
	},
	{
		name: "strict equality of two values",
		source: `
const spelled = (text) => (text + "\\u20ac").slice(0, -1);
const one = {}, list = [one], mark = Symbol("mark"), big = 2n ** 70n;
const both = ([left, right]) => [{ left, right }, { left: right, right: left }];
${asking(
	"x.left === x.right",
	"x.right !== x.left",
	`({
    words: [[one, one], [one, {}], [list, one], [list, both], [mark, mark], [mark, Symbol("mark")], [mark, "mark"],
      [true, true], [true, false], [null, undefined], [null, one], [undefined, undefined], [true, 1], [1.5, one], [1, list],
      ["left", "left"], ["left", "right"], ["left", one], [7, 7], [7, 8], [1.5, 1.5], [NaN, NaN], [undefined, "undefined"],
      [0, -0], [1.5, 2.5], [7, 7.5], [NaN, 1]],
    alike: [[spelled("Identifier"), "Identifier"], [spelled("Identifier"), spelled("Identifier")],
      [spelled("Identifier"), spelled("Identifies")],
      [1n, BigInt(1)], [big, 2n ** 70n], [big, 1n]],
  })[mode].flatMap(both)`,
)}`,
		runs: [
			{ mode: "words", calls: { strictEquals: [0, 0] } },
			{ mode: "alike", calls: { strictEquals: [iterations, 4 * iterations] } },
		],
	},
	{
		name: "strict equality with what module variables hold",
		source: `
var MARK = /* @__PURE__ */ Symbol("mark");
var STOP = {};
let OPEN = [];
const values = [MARK, STOP, OPEN, Symbol("mark"), {}, "mark", "ma" + String("rk"), 1, 1.5, NaN, null, undefined, true, 1n];
${asking(
	"x === MARK || x === STOP || OPEN === x",
	"MARK !== x && x !== STOP && x !== OPEN",
	"values",
)}`,
		runs: [{ mode: "any value", calls: { strictEquals: [0, 0] } }],
	},
	{
		name: "equality with a string literal of one code unit",
		source: asking(
			'x === "\\u00e9"',
			'"\\u00e9" !== x',
			`({
    other: ["", "\\u00e9\\u00e9", "e\\u0301", 233, null, undefined, ["\\u00e9"], { length: 1 }],
    single: ["\\u00e9", "e", "caf\\u00e9".at(-1), "\\u00e9\\u20ac"[0], "\\u20ac"],
  })[mode]`,
		),
		runs: [
			{ mode: "other", calls: { stringEqualsCodeUnit: [0, 0] } },
			{
				mode: "single",
				// All four comparisons share one read, which only calls for a unit that isn't in
				// the string's own cell.
				calls: { codeUnit: [1, iterations], stringEqualsCodeUnit: [0, 0] },
			},
		],
	},
];

const binaryData: ReadonlyArray<PathRow> = [
	...["Uint8ClampedArray", "Int16Array", "Uint32Array", "Float32Array"].map(
		(kind): PathRow => ({
			name: `${kind} elements and length over fixed, resizable and detached memory`,
			source: `
function probe(n, cut, buffer, change) {
  const view = new ${kind}(buffer);
  let total = 0, mixed = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change(buffer);
    const at = i & 3;
    view[at] = i * 40_000_000 - 700.5;
    const element = view[at];
    mixed = (mixed ^ element) + (element >>> 3) | 0;
    total += (element ?? 1) + view.length;
  }
  return [total, mixed];
}
export function run(mode, n) {
  const options = mode === "miss" ? { maxByteLength: 64 } : {};
  return probe(n, mode === "change" ? n / 2 : -1, new ArrayBuffer(32, options), (buffer) => buffer.transfer());
}`,
			runs: [
				{
					mode: "hit",
					calls: { getElement: noSlowPath, setElement: noSlowPath, getNamed: noSlowPath },
				},
				{ mode: "miss", calls: { getElement: everyTime, setElement: everyTime } },
				{ mode: "change", calls: { getElement: afterChange, setElement: afterChange } },
			],
		}),
	),
	...[
		{ kind: "Int16", bytes: 2, order: ", true" },
		{ kind: "Uint32", bytes: 4, order: ", (i & 1) === 0" },
		{ kind: "Float32", bytes: 4, order: ", false" },
		{ kind: "Float64", bytes: 8, order: "" },
	].map(({ kind, bytes, order }): PathRow => ({
		name: `DataView ${kind} access${order} in range, past the end and after shadowing`,
		source: `
function probe(n, cut, view, end, change) {
  let total = 0, rejected = 0;
  for (let i = 0; i < n; i++) {
    if (i === cut) change(view);
    const at = end + (i & 7);
    try {
      view.set${kind}(at, i * 40_000_000 - 700.5${order});
      total += view.get${kind}(at${order});
    } catch (error) { if (error instanceof RangeError) rejected++; }
  }
  return [total, rejected];
}
export function run(mode, n) {
  const view = new DataView(new ArrayBuffer(24), 3, 20);
  return probe(n, mode === "change" ? n / 2 : -1, view, { miss: 20, edge: ${20 - bytes - 3} }[mode] ?? 1,
    (target) => { target.get${kind} = target.getInt8; });
}`,
		runs: [
			{
				mode: "hit",
				calls: { native: noSlowPath, callDispatched: noSlowPath, getNamed: noSlowPath },
			},
			{ mode: "miss", calls: { native: everyTime } },
			// Of every eight offsets four are in range.
			{ mode: "edge", calls: { native: afterChange } },
			// A view with a property of its own reads both of its accessors as other objects do.
			{ mode: "change", calls: { native: noSlowPath, callDispatched: everyTime } },
		],
	})),
	{
		name: "a uint32 element that an unexpected setter gets as a Number",
		source: `
function probe(n, sink) {
  const words = new Uint32Array([4_000_000_000]);
  let count = 2_147_483_640;
  for (let i = 0; i < n; i++) {
    const word = words[0];
    count += 1;
    sink.setUint32(i, word);
  }
  return [count, sink.sum];
}
export function run(mode, n) {
  const sink = { sum: 0, setUint32(at, value) { this.sum += value; } };
  return probe(n, sink);
}`,
		runs: [{ mode: "overflow", calls: { getElement: noSlowPath } }],
	},
];

const copies: ReadonlyArray<PathRow> = [
	{
		name: "fields after an object spread of one shape and of a dictionary",
		source: `
function probe(n, cut, plain, other) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    const copy = { ...(i < cut ? plain : other), kind: i, last: 1 };
    total += copy.kind + copy.last + copy.first + Object.keys(copy).length;
  }
  return total;
}
export function run(mode, n) {
  const plain = { first: 1, kind: "old" };
  const other = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ["key" + i, i]));
  other.first = 2;
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, plain, other);
}`,
		runs: ["hit", "miss", "change"].map((mode) => ({
			mode,
			calls: { "runtime.literalDefine": [0, 0] },
		})),
	},
	...[
		{ pattern: "[first, second]", counter: "destructure" as const },
		{ pattern: "[first, , second]", counter: "destructureSkipping" as const },
	].map(({ pattern, counter }): PathRow => ({
		name: `array pattern ${pattern} over an Array and over a Set`,
		source: `
function probe(n, cut, list, other) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    const ${pattern} = i < cut ? list : other;
    total += first * 2 + second;
  }
  return total;
}
export function run(mode, n) {
  return probe(n, mode === "miss" ? 0 : mode === "change" ? n / 2 : n, [3, 4, 5], new Set([6, 7, 8]));
}`,
		runs: guarded(counter),
	})),
	{
		name: "array pattern over a hole, a short Array and a replaced protocol",
		source: `
function probe(n, input) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    const [first, second = 40] = input;
    total += first + second;
  }
  return total;
}
export function run(mode, n) {
  if (mode === "short") return probe(n, [1]);
  if (mode === "hole") return probe(n, [1, , 3]);
  const list = [1, 2];
  list[Symbol.iterator] = function* () { yield 5; yield 6; };
  return probe(n, list);
}`,
		runs: ["short", "hole", "protocol"].map((mode) => ({
			mode,
			calls: { destructure: everyTime },
		})),
	},
];

/** Compiled code asks the runtime for more cells whenever it has filled those at hand. */
const inPlace = [0, iterations / 5] as const;

/** Keeps every hundredth value while the others die, so that later ones reuse their cells. */
function creation(
	name: string,
	create: string,
	check: string,
	calls: Bounds,
	setup = "",
): PathRow {
	const modes = [
		{ mode: "plain", calls },
		{ mode: "collected", calls, env: { MAL_GC_STRESS: "64", MAL_GC_VERIFY: "1" } },
	];
	return {
		name,
		source: `
${setup}
function probe(n, words, kept) {
  for (let i = 0; i < n; i++) {
    const word = words[i & 3], cell = { word };
    const made = ${create};
    if (i % 100 === 0) kept.push(made);
    kept[0] = made;
  }
}
export function run(mode, n) {
  const kept = [];
  probe(n, ["a", "b", "c", "d"], kept);
  return kept.map((made) => ${check});
}`,
		runs: modes,
	};
}

const manyFields = Array.from({ length: 14 }, (_, index) => `f${index}: i`).join(", ");
const manyElements = Array.from({ length: 11 }, () => "i").join(", ");
const objectText =
	"[Object.entries(made), Object.getPrototypeOf(made) === Object.prototype]";
const arrayText =
	"[made.length, made.concat(1), (made.push(cellOf), made.length), Object.isExtensible(made)]";
const cellOf = "const cellOf = 5;";

const creations: ReadonlyArray<PathRow> = [
	creation("an object literal", "{ i, word, half: i / 2, cell }", objectText, {
		object: inPlace,
	}),
	creation("an object literal with an index key", "{ word, 1: i }", objectText, {
		object: everyTime,
	}),
	creation(
		"an object literal with a prototype",
		"{ word, __proto__: cell }",
		"[Object.keys(made), Object.getPrototypeOf(made).word]",
		{ object: [iterations, iterations + inPlace[1]] },
	),
	creation(
		"an object literal with a getter",
		"{ word, get later() { return this.word + i; } }",
		"[made.later, Object.keys(made)]",
		{ object: everyTime },
	),
	creation(
		"an object literal with more fields than a small cell holds",
		`{ ${manyFields} }`,
		objectText,
		{ object: everyTime },
	),
	creation("an array literal", "[i, word, cell]", arrayText, { array: inPlace }, cellOf),
	creation(
		"an array literal of Numbers",
		"[i, i / 2]",
		arrayText,
		{ array: inPlace },
		cellOf,
	),
	creation("an empty array literal", "[]", arrayText, { array: inPlace }, cellOf),
	creation(
		"an array literal with more elements than a small cell holds",
		`[${manyElements}]`,
		arrayText,
		{ array: everyTime },
		cellOf,
	),
	creation(
		"a closure over a changing binding",
		"((start) => { let at = start; return (by) => (at += by) + word; })(i)",
		'[made(1), made(2), made.name, made.length, typeof made.prototype, Object.hasOwn(made, "name")]',
		{ closure: inPlace, captures: inPlace },
	),
];

const noArguments = { "runtime.argumentsObject": noSlowPath } as const;
const builtArguments = { "runtime.argumentsObject": everyTime } as const;

/** What `read` gives for calls with `given` arguments, made by a function that stays a call. */
function argumentReads(
	name: string,
	read: string,
	runs: PathRow["runs"],
	extra: Pick<PathRow, "pack"> & { readonly before?: string } = {},
): PathRow {
	const { before = "", ...pack } = extra;
	return {
		name,
		...pack,
		source: `
function probeArguments() { ${read} }
function probeCalls(n, given) {
  let last;
  for (let i = 0; i < n; i++)
    last = given === 0 ? probeArguments() : given === 1 ? probeArguments(i) : probeArguments(i, "b", null);
  return last;
}
export function run(mode, n) {
  ${before}
  return probeCalls(n, Number(mode));
}`,
		runs,
	};
}
const givenCounts = (calls: Bounds) => ["0", "1", "3"].map((mode) => ({ mode, calls }));

const argumentPaths: ReadonlyArray<PathRow> = [
	...[
		'return [arguments.length > 0 ? arguments[0] : "none", arguments.length >= 2 ? arguments[1] : "none"];',
		"return [1 < arguments.length && arguments[1] !== undefined ? arguments[1] : 7, arguments.length];",
		'if (!arguments.length) return "none"; return arguments[0];',
		'if (arguments.length === 3) return [arguments[2], arguments[0]]; return "other";',
		'switch (arguments.length) { case 0: return "none"; case 1: return arguments[0]; default: return arguments[1]; }',
	].map((read) =>
		argumentReads(
			`arguments that a test found: ${read}`,
			read,
			givenCounts(read.startsWith("switch") ? {} : noArguments),
		),
	),
	...[
		'return arguments.length > 0 ? arguments[1] : "none";',
		'return arguments.length < 2 ? arguments[1] : "many";',
		'let last = "none"; if (arguments.length > 1 || last) last = arguments[1]; return last;',
	].map((read) =>
		argumentReads(`arguments that a test may miss: ${read}`, read, [
			{ mode: "1", calls: builtArguments },
			{ mode: "3", calls: noArguments },
		]),
	),
	argumentReads(
		"arguments that a prototype has",
		'return [arguments.length > 0 ? arguments[1] : "none", arguments.length > 1 ? arguments[1] : "none"];',
		[
			{ mode: "0", calls: {} },
			{ mode: "1", calls: builtArguments },
			{ mode: "3", calls: noArguments },
		],
		{
			pack: "mutable",
			before:
				'Object.defineProperty(Object.prototype, "1", { configurable: true, get() { return Object.prototype.toString.call(this) + this.length; } });',
		},
	),
	{
		name: "a length compared with a constant",
		source: `
const probes = [
  function probeMore(input) { return input.length > 2 ? 1 : 0; },
  function probeAtMost(input) { return 2 >= input.length ? 1 : 0; },
  function probeEqual(input) { return input.length === 3 ? 1 : 0; },
  function probeOther(input) { if (input.length !== 0) return 1; return 0; },
];
function probe(n, inputs) {
  return probes.map((test) => {
    let seen = 0;
    for (let i = 0; i < n; i++) seen += test(inputs[i % inputs.length]);
    return seen;
  });
}
export function run(mode, n) {
  const own = [[1, 2, 3], [], "four", "", [1, 2], "x"];
  const other = [{ length: 2.5 }, { length: "3" }, {}, { get length() { return NaN; } }, new Uint8Array(3)];
  return probe(n, mode === "hit" ? own : [...own, ...other]);
}`,
		runs: [
			{ mode: "hit", calls: { binary: noSlowPath, strictEquals: noSlowPath } },
			{ mode: "other", calls: {} },
		],
	},
];

/** The slow path of a site that gets a cell from the collector now and then, and learns first. */
const seldom = [0, iterations / 10] as const;
const nearlyAlways = [iterations - iterations / 10, iterations] as const;

/** Instances of a copied constructor, whose first fields go into the cell as it is made. */
function instances(
	name: string,
	definition: string,
	runs: ReadonlyArray<Run>,
	seen = "Object.entries(made)",
	given = '"last"',
): PathRow {
	return {
		name,
		source: `
const log = [];
${definition}
function probe(n, cut, change) {
  let made;
  for (let i = 0; i < n; i++) {
    if (i === cut) change();
    made = new Made(i, ${given});
    log[i & 7] = made;
  }
  return made;
}
export function run(mode, n) {
  const change = () => {
    if (mode === "frozen") Object.defineProperty(Made.prototype, "second", { value: 1, writable: false });
    else if (mode === "parent") Object.setPrototypeOf(Made.prototype, { set second(value) { log[9] = value; } });
    else Object.defineProperty(Made.prototype, "second", { set(value) { log[9] = [Object.keys(this), value]; } });
  };
  let made;
  try { made = probe(n, mode === "hit" ? -1 : mode === "miss" ? 0 : n / 2, change); }
  catch (error) { return [error.name, log.length]; }
  return [${seen}, log.slice(0, 8).map((one) => Object.keys(one)), log[8], log[9]];
}`,
		runs,
	};
}

const instanceRows: ReadonlyArray<PathRow> = [
	instances(
		"fields that a constructor assigns",
		"class Made { constructor(a, b) { this.first = a; this.second = b; this.third = 0.5; } }",
		[
			{ mode: "hit", calls: { newReceiver: seldom, setNamed: seldom } },
			{ mode: "miss", calls: { newReceiver: nearlyAlways } },
			{ mode: "change", calls: { newReceiver: [half, half + iterations / 10] } },
			{ mode: "parent", calls: { newReceiver: [half, half + iterations / 10] } },
			{ mode: "frozen", calls: { newReceiver: seldom } },
		],
	),
	instances(
		"class fields, one of them assigned again, next to a fresh array and a string",
		'class Made { first = 0; list = null; constructor(a, b) { this.first = a; this.items = [a, b]; this.kind = "made"; this.second = b; } }',
		[
			{
				mode: "hit",
				calls: { newReceiver: seldom, setNamed: seldom, define: [0, 2 * seldom[1]] },
			},
			{ mode: "change", calls: { newReceiver: [half, half + iterations / 10] } },
		],
	),
	instances(
		"an inherited setter that runs before the getter behind it",
		'let order = ""; const from = { get value() { order += "get "; return 3; } }; class Made { set second(value) { order += "set "; } constructor(a, b) { this.third = a; this.second = b; this.first = b.value; } }',
		[{ mode: "hit", calls: { newReceiver: nearlyAlways } }],
		"Object.entries(made), order.slice(-8)",
		"from",
	),
	instances(
		"an inherited setter that writes the binding read behind it",
		"let order = 0; class Made { set second(value) { order++; } constructor(a, b) { this.third = a; this.second = b; this.first = order; } }",
		[{ mode: "hit", calls: { newReceiver: nearlyAlways } }],
	),
	instances(
		"a value read from an object, whose getter runs before the store",
		"const from = { get value() { log[8] = (log[8] ?? 0) + 1; return 3; } }; class Made { constructor(a, b) { this.first = from.value; this.second = b; } }",
		[
			{ mode: "hit", calls: { newReceiver: seldom } },
			{ mode: "change", calls: { newReceiver: seldom } },
		],
	),
	instances(
		"an instance that refers to itself",
		"class Made { constructor(a, b) { this.first = a; this.self = this; this.second = b; } }",
		[{ mode: "hit", calls: { newReceiver: seldom } }],
		"made.self === made, made.first, made.second",
	),
];

const rows = [
	...creations,
	...argumentPaths,
	...kinds,
	...literals,
	...numeric,
	...numericEdges,
	...fields,
	...lengths,
	privateMembers,
	...caches,
	...collectionPaths,
	typed,
	...math,
	...settled,
	...bindings,
	...calls,
	...stackPaths,
	...prototypePaths,
	...builtinMethods,
	...binaryData,
	...copies,
	...instanceRows,
];
function execute(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
	const { error, status, stdout, stderr } = spawnSync(command, args, {
		encoding: "utf8",
		// A run that collects at every allocation takes seconds on a busy CI runner.
		timeout: 12_000,
		...(env === undefined ? {} : { env: { ...process.env, ...env } }),
	});
	if (error !== undefined) throw error;
	expect(status, stderr).toBe(0);
	return { stdout, stderr };
}

describe.skipIf(!buildsNative)("native inline paths", () => {
	let directory: string;
	const harnesses: Array<ProgramHarness> = [];
	let extra: ReadonlyArray<string>;

	beforeAll(() => {
		directory = mkdtempSync(path.join(tmpdir(), "mal-inline-paths-"));
		extra = helperCountObjects(directory, hostTarget!);
	});

	function buildFor(group: PathRow["pack"]) {
		const pack = readPack(
			group === "mutable"
				? prepareHostPack({ primordials: "mutable" }).packJson
				: preparedPack(),
		);
		const harness = new ProgramHarness(pack);
		harnesses.push(harness);
		const files = new Map<string, string>();
		const imports: Array<string> = [];
		const cases: Array<string> = [];
		for (const [index, row] of rows.entries()) {
			if (row.pack !== group) continue;
			const id = `row-${index}.mjs`;
			files.set(id, row.source);
			imports.push(`import { run as row${index} } from "./${id}";`);
			cases.push(`case "${index}": result = await row${index}(mode, n, arg); break;`);
		}
		const entry = `${group ?? "main"}.mjs`;
		files.set(
			entry,
			`
${imports.join("\n")}
const [, , row, mode, size, arg] = process.argv;
const n = Number(size);
let result;
switch (row) { ${cases.join("\n")} }
console.log(JSON.stringify(result, (_, value) => {
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return String(value) + "n";
  if (Object.is(value, -0)) return "-0";
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  return value;
}));
`,
		);
		for (const [name, source] of files) writeFileSync(path.join(directory, name), source);
		return {
			node: path.join(directory, entry),
			native: harness.build(files, entry, extra, {
				// A copy would run what is counted outside the function that counts it.
				staysCalled: (symbol) => symbol.includes("$probe"),
				sharesDispatch: true,
				...(group === "precise" ? { preciseRoots: true } : {}),
				mapFamily(object, family) {
					const name = family.entry?.family ?? family.name;
					if (!/(?:^|[/<])probe/.test(name)) return object;
					return redirectHelpers(
						object,
						hostTarget!,
						name.startsWith("probeRequest")
							? "poll"
							: family.entry?.signature === undefined
								? "ordinary"
								: "private",
					);
				},
			}).executable,
		};
	}

	afterAll(() => {
		for (const harness of harnesses) harness.dispose();
		if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
	});

	for (const group of new Set(rows.map(({ pack }) => pack))) {
		describe(group === undefined ? "default pack" : `${group} pack`, () => {
			let build: ReturnType<typeof buildFor>;
			beforeAll(() => {
				build = buildFor(group);
			}, 30 * 60_000);
			for (const [index, row] of rows.entries()) {
				if (row.pack !== group) continue;
				for (const run of row.runs) {
					test(
						[row.name, run.mode, ...(run.args ?? [])].join(" / "),
						() => {
							const args = [
								String(index),
								run.mode,
								String(iterations),
								...(run.args ?? []),
							];
							const expected = execute(process.execPath, [build.node, ...args]);
							const actual = execute(build.native, args, run.env);
							const counts = readHelperCounts(actual.stderr);
							const report = process.env.MALIGATOR_PATH_COUNTS;
							if (report !== undefined) {
								const record = {
									path: row.name,
									mode: run.mode,
									args: run.args,
									agreesWithNode: actual.stdout === expected.stdout,
									counts: Object.fromEntries(
										[...counts].filter(
											([key, count]) => count !== 0 || Object.hasOwn(run.calls, key),
										),
									),
								};
								appendFileSync(report, `${JSON.stringify(record)}\n`);
							}
							expect(actual.stdout).toBe(expected.stdout);
							for (const [helper, [min, max]] of Object.entries(run.calls)) {
								// A row that doesn't name both means whichever entry of `probe` runs.
								const inEntry = `private.${helper}` as HelperCounter;
								const count =
									counts.get(helper as HelperCounter)! +
									(Object.hasOwn(run.calls, inEntry) ? 0 : (counts.get(inEntry) ?? 0));
								expect(
									count >= min && count <= max,
									`${row.name} / ${run.mode}: ${helper} called ${count} times (expected ${min} to ${max} for ${iterations} iterations)`,
								).toBe(true);
							}
						},
						15_000,
					);
				}
			}
		});
	}
});
