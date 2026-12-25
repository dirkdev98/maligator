import assert from "node:assert";
import { createSecretKey } from "node:crypto";
import { _extend, isDeepStrictEqual, isPartialDeepStrictEqual } from "node:util";

const loose = (a, b) => {
	try {
		assert.deepEqual(a, b);
		return true;
	} catch {
		return false;
	}
};
const partial = (a, b) => {
	try {
		assert.partialDeepStrictEqual(a, b);
		return true;
	} catch {
		return false;
	}
};
class Point {
	constructor(x) {
		this.x = x;
	}
}
const symbol = Symbol("s");
const cyclicA = { name: "a" };
cyclicA.self = cyclicA;
const cyclicB = { name: "a" };
cyclicB.self = cyclicB;
const errorA = new Error("boom");
const errorB = new Error("boom");
errorB.stack = "different";
const regexpA = /x/g;
const regexpB = /x/g;
regexpB.lastIndex = 2;
const cases = [
	["identical primitives", 1, 1],
	["zero and negative zero", 0, -0],
	["NaN", NaN, NaN],
	["number and string", 1, "1"],
	["null and undefined", null, undefined],
	["plain objects", { a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }],
	["different values", { a: 1 }, { a: 2 }],
	["missing key", { a: 1 }, { a: 1, b: undefined }],
	["prototype", new Point(1), { x: 1 }],
	["class instances", new Point(1), new Point(1)],
	["symbol keys", { [symbol]: 1 }, { [symbol]: 2 }],
	["holes", [1, , 3], [1, undefined, 3]],
	["array extras", Object.assign([1], { k: 1 }), [1]],
	[
		"maps",
		new Map([
			[1, { a: 1 }],
			[{ k: 1 }, "v"],
		]),
		new Map([
			[{ k: 1 }, "v"],
			[1, { a: 1 }],
		]),
	],
	["map values differ", new Map([[1, 1]]), new Map([[1, "1"]])],
	["sets", new Set([1, { a: 1 }]), new Set([{ a: 1 }, 1])],
	["sets loose primitives", new Set([1]), new Set(["1"])],
	["dates", new Date(0), new Date(0)],
	["dates differ", new Date(0), new Date(1)],
	["regexps lastIndex", regexpA, regexpB],
	["regexps flags", /x/g, /x/i],
	["boxed", new Number(1), new Number(1)],
	["boxed differ", new String("a"), new String("b")],
	["errors ignore stack", errorA, errorB],
	["errors differ", new Error("a"), new TypeError("a")],
	["typed arrays", new Uint8Array([1, 2]), new Uint8Array([1, 2])],
	["typed array kinds", new Uint8Array([1]), new Int8Array([1])],
	["float zero", new Float64Array([0]), new Float64Array([-0])],
	["array buffers", new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2]).buffer],
	["cycles", cyclicA, cyclicB],
	["array vs object", [1], { 0: 1 }],
	["functions", () => {}, () => {}],
];
for (const [name, a, b] of cases) {
	console.log(name, isDeepStrictEqual(a, b), loose(a, b), isPartialDeepStrictEqual(a, b));
}
console.log("partial object", partial({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 2 } }));
console.log("partial mismatch", partial({ a: 1 }, { a: 2 }));
console.log("partial array", partial([1, 2, 3], [1, 3]));
console.log("partial set", partial(new Set([1, 2, 3]), new Set([2])));

const k = { id: 1 };
const wide = { id: 1, extra: true };
for (const [label, actual, expected] of [
	["null prototype", Object.assign(Object.create(null), { x: 1 }), new Point(1)],
	["inherited key", Object.create({ a: 1 }), { a: 1 }],
	["boxed bigint", Object(1n), Object(2n)],
	["boxed symbol", Object(symbol), Object(Symbol("s"))],
	["subset symbol", { [symbol]: { x: 1, y: 2 } }, { [symbol]: { y: 2 } }],
	[
		"map subset",
		new Map([
			[null, 1],
			[
				{ x: 1, y: 2 },
				{ a: 3, b: 4 },
			],
		]),
		new Map([[{ y: 2 }, { a: 3 }]]),
	],
	[
		"map distinct entries",
		new Map([
			[k, 0],
			["x", 0],
			[1, 0],
		]),
		new Map([
			[{ id: 1 }, 0],
			[{ id: 1 }, 0],
		]),
	],
	["two overlapping set members", new Set([wide, k]), new Set([{ id: 1 }, wide])],
	["set identity reserved", new Set([k, 0, {}]), new Set([k, { id: 1 }])],
	["set subset", new Set([null, { x: 1, y: 2 }, 3]), new Set([{ y: 2 }])],
	["ordered array", [1, { x: 1, y: 2 }, 3], [{ x: 1 }, 3]],
	["missing array element", [1, 2, 3], [3, 1]],
	["sparse subset", [1, 2], [, 2]],
	["bytes across elements", new Uint16Array([0x0101, 0x0202]), new Uint16Array([0x0201])],
	["buffer order", Uint8Array.of(1, 2, 3).buffer, Uint8Array.of(3, 1).buffer],
	[
		"view subsequence",
		new DataView(Uint8Array.of(0, 1, 2, 3).buffer, 1),
		new DataView(Uint8Array.of(1, 3).buffer),
	],
	[
		"view offset",
		new DataView(Uint8Array.of(1, 2, 3).buffer, 1),
		new DataView(Uint8Array.of(1).buffer),
	],
	["cycle subset", cyclicA, { self: {} }],
	["error subset", new Error("detail", { cause: 1 }), new Error()],
	[
		"getter throws",
		{
			get x() {
				throw new Error("read x");
			},
		},
		{ x: 1 },
	],
]) {
	try {
		console.log(label, isPartialDeepStrictEqual(actual, expected));
	} catch (error) {
		console.log(label, error.message);
	}
}
for (const [target, key] of [
	[undefined, "k"],
	[null, "k"],
	[42, "a'b"],
	[true, "é"],
	[7n, "k"],
	[symbol, "k"],
	["az", "0"],
	["az", "length"],
	["az", "2"],
]) {
	try {
		_extend(target, { [key]: true });
	} catch (error) {
		console.log(error.name, error.message);
	}
}
const secretKey = (text) => createSecretKey(Buffer.from(text));
for (const [label, other] of [
	["same key material", "secret-a"],
	["other key material", "secret-b"],
]) {
	console.log(
		label,
		isDeepStrictEqual(secretKey("secret-a"), secretKey(other)),
		loose(secretKey("secret-a"), secretKey(other)),
	);
}
