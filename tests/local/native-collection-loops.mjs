// Prints what loops, patterns and `instanceof` see of collections that change under them or
// answer in their own way.
const log = (name, ...values) =>
	console.log(
		name,
		JSON.stringify(values, (_, value) => (value === undefined ? "undefined" : value)),
	);
const outcome = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
};
const collect = globalThis.gc ?? (() => {});

function sum(list) {
	let total = 0;
	for (let index = 0; index < list.length; index++) total += list[index];
	return total;
}
function fill(list, value) {
	"use strict";
	for (let index = 0; index < list.length; index++) list[index] = value;
	return list;
}
function last(list) {
	return list[list.length - 1];
}
function visit(list, change) {
	const seen = [];
	for (let index = 0; index < list.length; index++) {
		seen.push(list[index]);
		change(list, index);
	}
	return seen;
}
function each(iterable, change = () => {}) {
	const seen = [];
	for (const item of iterable) {
		seen.push(item);
		change(iterable, item);
	}
	return seen;
}
function first(iterable) {
	for (const item of iterable) return item;
	return "none";
}
function pairs(iterable, change = () => {}) {
	const seen = [];
	for (const [key, value] of iterable) {
		seen.push(key, value);
		change(iterable, key);
	}
	return seen;
}
function nested(iterable) {
	const seen = [];
	for (const [key, [head, ...tail]] of iterable) seen.push(key, head, tail.length);
	return seen;
}
function captured(iterable) {
	const readers = [];
	for (const [key, value] of iterable) readers.push(() => `${key}=${value}`);
	return readers.map((read) => read());
}
function wide(iterable) {
	const seen = [];
	for (const [key, value, third, fourth = "none"] of iterable)
		seen.push(key, value, third, fourth);
	return seen;
}
function keys(iterable) {
	const seen = [];
	for (const [key] of iterable) seen.push(key);
	return seen;
}
function values(iterable) {
	const seen = [];
	for (const [, value] of iterable) seen.push(value);
	return seen;
}

// Elements.
log("dense", sum([1, 2, 3]), last([1, 2, 3]), last([]));
log("double", sum([0.5, 2, -0]), Object.is(last([-0]), -0));
const holey = [1, , 3];
log(
	"hole",
	sum(holey),
	visit(holey, () => {}),
	each(holey),
	1 in fill(holey, 4),
);
const long = [1];
long.length = 4;
log(
	"short storage",
	each(long),
	visit(long, () => {}),
	fill(long, 2),
);
log("sparse", last(Object.assign([], { 4000000000: 7 })));
log(
	"frozen",
	outcome(() => fill(Object.freeze([1, 2]), 5)),
	sum(Object.freeze([1, 2])),
);
log(
	"sealed",
	outcome(() => fill(Object.seal([1, 2]), 5)),
);
const accessor = [1, 2, 3];
Object.defineProperty(accessor, 1, {
	get: () => 20,
	set: (value) => log("set", value),
	configurable: true,
});
log("accessor", sum(accessor), fill(accessor, 6));
const readonly = [1, 2, 3];
Object.defineProperty(readonly, 1, { value: 2, writable: false });
log(
	"read-only element",
	outcome(() => fill(readonly, 8)),
	readonly,
);
log("kinds", fill([1, 2], "text"), fill(["a", {}], 1.5), fill([1.5, 2], { key: 1 }));
log(
	"shortened",
	visit([1, 2, 3, 4], (list, index) => index === 1 && list.pop()),
);
log(
	"length assigned",
	visit([1, 2, 3, 4], (list, index) => index === 0 && (list.length = 2)),
);
log(
	"emptied and grown",
	visit([1, 2, 3], (list, index) => {
		if (index !== 0) return;
		list.length = 0;
		for (let item = 0; item < 100; item++) list.push(item);
		list.length = 4;
	}),
);
log(
	"grown",
	visit([1, 2], (list) => list.length < 40 && list.push(list.length)),
);
log(
	"shifted",
	visit([1, 2, 3, 4, 5], (list, index) => index < 2 && list.shift()),
);
const proxied = [];
const proxy = new Proxy([1, 2], {
	get(target, key, receiver) {
		proxied.push(String(key));
		return Reflect.get(target, key, receiver);
	},
});
log("proxy", sum(proxy), last(proxy), proxied);
log(
	"others",
	sum("123"),
	sum({ length: 2, 0: 5, 1: 6 }),
	sum(new Uint8Array([7, 8])),
	last("text"),
);
log("keys", [1, 2]["1"], [1, 2][1.5], [1, 2][-1], [1, 2][4294967295]);
const inherits = Object.setPrototypeOf([1, , 3], { 1: 30, __proto__: Array.prototype });
log(
	"inherited element",
	sum(inherits),
	outcome(() => each(inherits)),
);

// Iteration.
class Doubled extends Array {
	*[Symbol.iterator]() {
		for (let index = 0; index < this.length; index++) yield this[index] * 2;
	}
}
class Plain extends Array {}
log(
	"subclass",
	each(Doubled.from([1, 2])),
	sum(Doubled.from([1, 2])),
	each(Plain.from([1, 2])),
);
log(
	"spread",
	[...Doubled.of(1, 2)],
	[...holey],
	[...long],
	[0, ...[], ...[1, 2], 3],
	[..."a\u{1F600}b"],
);
log("spread own", [
	...Object.assign([1], {
		[Symbol.iterator]: function* () {
			yield "own";
		},
	}),
]);
log(
	"spread many",
	[...Array.from({ length: 5000 }, (_, index) => index)].length,
	Math.max(...[4, 9, 2]),
);
log("spread hole", Object.keys([...[1, , 3]]), [...accessor]);
log(
	"shortened of",
	each([1, 2, 3], (list) => list.pop()),
);
log(
	"grown of",
	each([1, 2], (list) => list.length < 30 && list.push(list.length)).length,
);
log(
	"early exit",
	first([5, 6]),
	first([]),
	first(new Set([7])),
	first(new Map([[1, 2]])),
	first("xy"),
);

// Closing.
const closing = [];
const iterator = (items) => ({
	[Symbol.iterator]: () => ({
		next: () =>
			items.length > 0 ? { value: items.shift(), done: false } : { done: true },
		return: () => (closing.push("return"), {}),
	}),
});
log("closed", first(iterator([1, 2])), keys(iterator([[1], [2]])), closing);
log(
	"inner exits",
	(() => {
		const seen = [];
		outer: for (const [key, value] of new Map([
			[1, [1, 2]],
			[2, [3, 4]],
			[3, [5]],
		])) {
			for (const item of value) {
				if (item === 2) continue outer;
				if (item === 4) break outer;
				seen.push(key, item);
			}
		}
		return seen;
	})(),
);
const thrown = new Map([
	[1, 2],
	[3, 4],
]);
log(
	"throw",
	outcome(() =>
		pairs(thrown, () => {
			throw new RangeError("stop");
		}),
	),
);
thrown.delete(1);
log("after a throw", pairs(thrown), thrown.size);

// Entries.
const map = () =>
	new Map([
		["a", 1],
		["b", 2],
		["c", 3],
		["d", 4],
	]);
log("entries", pairs(map()), keys(map()), values(map()), wide(map()), captured(map()));
log(
	"nested",
	nested(
		new Map([
			["a", [1, 2, 3]],
			["b", "xyz"],
		]),
	),
);
log(
	"not a pair",
	outcome(() => nested(new Map([["a", 1]]))),
);
log(
	"iterators",
	pairs(map().entries()),
	each(map().keys()),
	each(map().values()),
	each(new Set("ab").entries()),
);
log(
	"arrays",
	pairs([[1, 2], [3], [], "xy"]),
	pairs(Object.entries({ q: 1 })),
	pairs([5, 6].entries()),
);
log(
	"bad entry",
	outcome(() => pairs([[1, 2], 3])),
	outcome(() => pairs([null])),
	outcome(() => pairs(4)),
);
log(
	"deleted ahead",
	pairs(map(), (one, key) => key === "a" && one.delete("c")),
);
log(
	"deleted behind",
	pairs(map(), (one, key) => one.delete(key)),
);
log(
	"added",
	pairs(map(), (one, key) => key.length < 3 && one.set(`${key}x`, 9)),
);
log(
	"moved",
	pairs(map(), (one, key) => key === "b" && (one.delete("a"), one.set("a", 5))),
);
log(
	"cleared",
	pairs(map(), (one, key) => key === "b" && (one.clear(), one.set("z", 6))),
);
log(
	"replaced value",
	pairs(map(), (one, key) => key === "a" && one.set("b", "new")),
);
log(
	"set deleted",
	each(new Set([1, 2, 3, 4]), (one, item) => item === 1 && one.delete(2)),
);
log(
	"set grown",
	each(new Set([1]), (one, item) => item < 50 && one.add(item + 1)).length,
);
log(
	"set cleared",
	each(new Set([1, 2, 3]), (one, item) => item === 2 && one.clear()),
);
const resizable = (size) => new Uint8Array(new ArrayBuffer(size, { maxByteLength: 8 }));
log(
	"typed arrays",
	each(new Int8Array([1, -2, 3])),
	each(new Uint32Array([4294967295, 0])),
	each(new Float64Array([0.5, 2, -1.5])),
	each(new BigInt64Array([1n, -2n])).map(String),
	each(new Uint8Array([1, 2, 3]).subarray(1).values()),
	each(new Uint8Array([1, 2, 3]), (view, item) => (view[2] = item + 5)),
	each(resizable(2), ({ buffer }) => buffer.byteLength < 5 && buffer.resize(5)),
	each(resizable(6), ({ buffer }) => buffer.resize(3)),
);
const { buffer } = new Uint8Array(4);
let detachedAfter = 0;
try {
	each(new Uint8Array(buffer), () => {
		detachedAfter++;
		buffer.transfer();
	});
} catch (error) {
	log("detached", error instanceof TypeError, detachedAfter);
}
const nestedSame = map();
log(
	"same map twice",
	(() => {
		const seen = [];
		for (const [outer] of nestedSame)
			for (const [inner] of nestedSame) if (inner > outer) seen.push(outer + inner);
		return seen;
	})(),
);
const visited = [];
map().forEach((value, key, one) => {
	visited.push(key, value);
	if (key === "a") one.delete("b");
	if (key === "c") one.set("e", 5);
});
log("forEach", visited);
const own = map();
own[Symbol.iterator] = function* () {
	yield ["own", 1];
};
log("own iterator", pairs(own), [...own]);
class Reversed extends Map {
	*[Symbol.iterator]() {
		yield* [...super.entries()].reverse();
	}
}
log("map subclass", pairs(new Reversed(map())), pairs(new (class extends Map {})(map())));
const allocating = new Map();
for (let index = 0; index < 300; index++) allocating.set({ index }, [index]);
let checked = 0;
for (const [key, value] of allocating) {
	if (key.index % 100 === 0) collect();
	const garbage = Array.from({ length: 20 }, () => ({ key }));
	if (garbage[3].key.index === value[0]) checked++;
}
log("collected", checked);
function* suspended(iterable) {
	for (const [key, value] of iterable) yield key + value;
}
const kept = (iterable) => {
	const seen = [];
	for (const entry of iterable) {
		const [key, value] = entry;
		seen.push(key, value, entry);
	}
	return seen;
};
const entryLengths = (iterable) => {
	let count = 0;
	for (const entry of iterable) {
		const [key] = entry;
		count += key.length + entry.length;
	}
	return count;
};
log("kept entry", kept(map()), entryLengths(map()));
log("suspended", [...suspended(map())], suspended(map()).next().value);

// Patterns.
const swap = ([x, y]) => [y, x];
const skipping = ([, second, , fourth]) => [second, fourth];
const defaults = ([x = "x", y = "y"]) => [x, y];
log(
	"patterns",
	swap([1, 2]),
	swap([1]),
	swap("ab"),
	swap(new Set([1, 2])),
	swap(map()),
	skipping([1, 2, 3, 4]),
);
log(
	"holes",
	defaults([, 2]),
	skipping([1, , 3]),
	swap(Doubled.of(1, 2)),
	outcome(() => swap({})),
);
log("getter", swap(accessor), defaults(long));

// instanceof.
const is = (value, target) => value instanceof target;
class Base {}
class Derived extends Base {}
function Old() {}
const samples = () => [
	new Base(),
	new Derived(),
	new Old(),
	{},
	[],
	1,
	null,
	"s",
	Object.create(null),
	Base,
];
const test = (target) =>
	samples()
		.map((value) => (is(value, target) ? 1 : 0))
		.join("");
const always = (target) => {
	let count = 0;
	for (let round = 0; round < 20; round++)
		for (const value of samples()) if (value instanceof target) count++;
	return count;
};
log(
	"instanceof",
	test(Base),
	test(Derived),
	test(Old),
	test(Object),
	test(Array),
	test(Function),
);
const old = new Old();
const checksOld = () => {
	const seen = [];
	for (let round = 0; round < 6; round++) {
		seen.push(old instanceof Old);
		if (round === 2) Old.prototype = {};
		if (round === 4)
			Object.defineProperty(Old, "prototype", { value: Object.getPrototypeOf(old) });
	}
	return seen;
};
log("replaced prototype", checksOld());
const derived = new Derived();
const checksDerived = () => {
	const seen = [];
	for (let round = 0; round < 8; round++) {
		seen.push(derived instanceof Derived);
		if (round === 1)
			Object.defineProperty(Base, Symbol.hasInstance, {
				value: () => false,
				configurable: true,
			});
		if (round === 3) delete Base[Symbol.hasInstance];
		if (round === 5) Object.setPrototypeOf(Derived.prototype, null);
		if (round === 6) Object.setPrototypeOf(derived, {});
	}
	return seen;
};
log("changed parent", checksDerived());
class Even {
	static [Symbol.hasInstance](value) {
		return value % 2 === 0;
	}
}
class StillEven extends Even {}
log("own test", is(2, Even), is(3, Even), is(4, StillEven), is(new Even(), Even));
class Counted {
	static made = 0;
	constructor() {
		Counted.made++;
	}
}
let counted = 0;
for (let round = 0; round < 50; round++) if (new Counted() instanceof Counted) counted++;
log("written statics", counted, Counted.made);
class Late {}
const late = new Late();
let answers = 0;
for (let round = 0; round < 20; round++) {
	if (late instanceof Late) answers++;
	if (round === 9) Late[Symbol.for("other")] = 1;
	if (round === 14)
		Object.defineProperty(Late, Symbol.hasInstance, { get: () => undefined });
}
log("late test", answers);
const handled = new Proxy({}, { getPrototypeOf: () => Base.prototype });
log(
	"proxies",
	is(handled, Base),
	is(Object.create(handled), Base),
	is(new Base(), new Proxy(Base, {})),
);
log("bound", is(new Base(), Base.bind(null)), is({}, Base.bind(null)));
log(
	"throws",
	...[{}, 1, () => {}, undefined, Object.assign(() => {}, { prototype: 3 })].map(
		(target) => outcome(() => is({}, target)),
	),
);
log(
	"primitive first",
	outcome(() => is(1, () => {})),
);
let reads = 0;
const getter = Object.defineProperty(function () {}.bind(), "prototype", {
	get: () => (reads++, Base.prototype),
});
log(
	"bound getter",
	outcome(() => is(new Base(), getter)),
	reads,
);
log(
	"many targets",
	always(Base),
	always(Derived),
	always(Object),
	[Array, Map, Set, Error, Date, RegExp, Promise, Function, Object].map((target) =>
		is([], target),
	),
);
const keptTargets = [];
for (let round = 0; round < 40; round++) {
	const Made = class {};
	keptTargets.push(is(new Made(), Made), is(new Made(), Base));
	if (round % 10 === 0) collect();
}
log("collected targets", keptTargets.filter(Boolean).length);

// One site sees many ordinary receivers before each different one.
const each10 = (ordinary, others) =>
	others.flatMap((other) => [...Array.from({ length: 10 }, ordinary), other]);
const oddOnes = (results) => results.filter((_, index) => index % 11 === 10);
const areBase = (list) => {
	const seen = [];
	for (const value of list) seen.push(value instanceof Base);
	return seen;
};
log(
	"one target",
	oddOnes(
		areBase(
			each10(
				() => new Base(),
				[
					handled,
					Object.create(handled),
					Object.assign(new Base(), { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }),
					Base.prototype,
					Base,
					null,
					3,
				],
			),
		),
	),
);
class Loud extends Array {
	push(value) {
		return `loud ${value}`;
	}
	pop() {
		return "loud";
	}
}
const appended = (lists) => {
	const seen = [];
	for (const list of lists)
		seen.push(outcome(() => [list.push("new"), list.length, list[list.length - 1]]));
	return seen;
};
const shortened = (lists) => {
	const seen = [];
	for (const list of lists) seen.push(outcome(() => [list.pop(), list.length]));
	return seen;
};
const receivers = () => [
	Object.assign([1], { push: (value) => `own ${value}`, pop: () => "own" }),
	Object.assign([1], { label: "named" }),
	Loud.of(1),
	Plain.of(1),
	[, 1],
	[1, ,],
	[],
	Object.freeze([1]),
	Object.seal([1]),
	Object.preventExtensions([1]),
	Object.defineProperty([1], "length", { writable: false }),
	accessor,
	{ push: (value) => value, pop: () => "object" },
];
log("append", oddOnes(appended(each10(() => [1, 2], receivers()))));
log("remove", oddOnes(shortened(each10(() => [1, 2], receivers()))));
const lengthTests = (list, index) => {
	let text = "";
	if (index < list.length) text += "a";
	if (index <= list.length) text += "b";
	if (index > list.length) text += "c";
	if (index >= list.length) text += "d";
	if (list.length < index) text += "e";
	if (list.length <= index) text += "f";
	if (list.length > index) text += "g";
	if (list.length >= index) text += "h";
	if (list.length === index) text += "i";
	if (list.length !== index) text += "j";
	return text;
};
const constantTests = (list) => {
	let text = "";
	if (list.length === 0) text += "a";
	if (list.length !== 2) text += "b";
	if (list.length > 1) text += "c";
	if (0 < list.length) text += "d";
	if (list.length < 100000) text += "e";
	if (list.length >= -1) text += "f";
	return text;
};
const below = (list, end) => {
	let count = 0;
	for (let index = 0; index < 4; index++) if (index < list.length) count++;
	for (let index = 3; index >= 0; index--) if (list.length <= index) count += 10;
	return count + end;
};
const measured = [
	[],
	[1, 2],
	"ab",
	"",
	new Uint8Array(2),
	{ length: 2 },
	{ length: 1.5 },
	{ length: "2" },
	{},
	new Array(4294967295),
	new Array(2147483648),
	lengthTests,
];
log(
	"length tests",
	measured.map((list) => [0, 2, 3].map((index) => lengthTests(list, index)).join()),
	measured.map(constantTests),
	measured.map((list) => below(list, 0)),
	outcome(() => below(null, 0)),
);

/** What is left of an entry whose pattern names nothing, or more than there is. */
const pattern = (entries) => {
	let steps = 0;
	const found = [];
	for (const [] of entries) steps++;
	for (const [a, b, c, d, e, f, g, h, i, j] of entries)
		found.push([a, b, c, d, e, f, g, h, i, j].join());
	return [steps, ...found];
};
log(
	"patterns",
	pattern(
		new Map([
			["a", 1],
			["b", 2],
		]),
	),
	pattern(new Set([[], [1, 2, 3]])),
);
