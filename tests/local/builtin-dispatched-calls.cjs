"use strict";

const lines = [];
const show = (name, run) => {
	let text;
	try {
		text = JSON.stringify(run());
	} catch (error) {
		text = `${error.name} ${error instanceof Error}`;
	}
	lines.push(`${name}: ${text}`);
};
// Each function is called through a parameter, so the call site doesn't know it.
const call = (method, receiver, ...args) => method.call(receiver, ...args);
// Without a list to spread, so that the arguments are in registers.
const on = (method, receiver) => method.call(receiver);
const onOne = (method, receiver, a) => method.call(receiver, a);
const none = (method) => method();
const one = (method, a) => method(a);
const two = (method, a, b) => method(a, b);
const three = (method, a, b, c) => method(a, b, c);
const five = (method, a, b, c, d, e) => method(a, b, c, d, e);

const traps = [];
const watched = (target) =>
	new Proxy(target, {
		isExtensible: (inner) => (traps.push("isExtensible"), Reflect.isExtensible(inner)),
		preventExtensions: (inner) => (
			traps.push("preventExtensions"),
			Reflect.preventExtensions(inner)
		),
		ownKeys: (inner) => (traps.push("ownKeys"), Reflect.ownKeys(inner)),
		getOwnPropertyDescriptor: (inner, key) => (
			traps.push(`describe ${String(key)}`),
			Reflect.getOwnPropertyDescriptor(inner, key)
		),
		defineProperty: (inner, key, value) => (
			traps.push(`define ${String(key)}`),
			Reflect.defineProperty(inner, key, value)
		),
	});

const plain = { b: 1, a: 2 };
const withAccessor = {
	get computed() {
		throw new Error("read");
	},
	last: 1,
};
for (const [name, value] of Object.entries({
	plain,
	withAccessor,
	empty: {},
	array: [1, 2],
	holes: [1, , 3],
	sealed: Object.seal({ x: 1 }),
	frozen: Object.freeze({ x: 1 }),
	frozenArray: Object.freeze([1]),
	frozenHoles: Object.freeze([, ,]),
	text: "ab",
	number: 1,
	nothing: undefined,
	nil: null,
	typed: new Uint8Array(2),
	date: new Date(0),
	arguments: (function () {
		return arguments;
	})(1, 2),
})) {
	show(`isFrozen ${name}`, () => one(Object.isFrozen, value));
	for (let turn = 0; turn < 3; turn++)
		show(`keys ${name}`, () => one(Object.keys, value));
	show(`Object ${name}`, () => one(Object, value) === value);
}
show("isFrozen of nothing", () => none(Object.isFrozen));
show("keys of nothing", () => none(Object.keys));
show("freeze of nothing", () => none(Object.freeze) === undefined);
show(
	"freeze returns it",
	() => one(Object.freeze, plain) === plain && one(Object.isFrozen, plain),
);
show("freeze an accessor", () => one(Object.isFrozen, one(Object.freeze, withAccessor)));
show("freeze typed", () => one(Object.freeze, new Uint8Array(1)));
show("write to it", () => {
	plain.a = 3;
});
const proxied = watched({ p: 1 });
show("proxy keys", () => one(Object.keys, proxied));
show("proxy isFrozen", () => one(Object.isFrozen, proxied));
show("proxy freeze", () => one(Object.freeze, proxied) === proxied);
show("proxy isFrozen after", () => one(Object.isFrozen, proxied));
show("traps", () => traps);

const named = { z: 1 };
delete named.z;
const dictionary = Object.create(null);
show("keys of emptied", () => one(Object.keys, named));
show("keys of a dictionary", () => {
	const before = one(Object.keys, dictionary);
	dictionary.added = 1;
	dictionary[2] = 2;
	return [before, one(Object.keys, dictionary)];
});
show("keys of an empty list are its own", () => {
	const keys = one(Object.keys, {});
	keys.push("own");
	return [keys, one(Object.keys, {})];
});
show("keys of a symbol only", () => one(Object.keys, { [Symbol("s")]: 1 }));
show("keys of hidden only", () =>
	one(Object.keys, Object.defineProperty({}, "hidden", { value: 1 })),
);

const tagOf = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype),
	Symbol.toStringTag,
).get;
for (const [name, value] of Object.entries({
	bytes: new Uint8Array(2),
	floats: new Float64Array(1),
	view: new DataView(new ArrayBuffer(1)),
	buffer: Buffer.from("a"),
	memory: new ArrayBuffer(1),
	proxy: new Proxy(new Uint8Array(1), {}),
	object: {},
	text: "a",
	nothing: undefined,
})) {
	show(`isView ${name}`, () => one(ArrayBuffer.isView, value));
	show(`isBuffer ${name}`, () => one(Buffer.isBuffer, value));
	show(`tag ${name}`, () => String(on(tagOf, value)));
}
show("isView of nothing", () => [none(ArrayBuffer.isView), none(Buffer.isBuffer)]);
show("isBuffer itself", () => Object.getOwnPropertyDescriptor(Buffer, "isBuffer"));
show("tag itself", () => [tagOf.name, tagOf.length, typeof tagOf.prototype]);

const same = [
	NaN,
	0,
	-0,
	1,
	1.5,
	"ab",
	["a", "b"].join(""),
	null,
	undefined,
	true,
	plain,
];
show("is", () => same.map((a) => same.map((b) => Number(two(Object.is, a, b))).join("")));
show("is of fewer", () => [
	none(Object.is),
	one(Object.is, 1),
	one(Object.is, undefined),
]);

const test = RegExp.prototype.test;
const patterns = {
	plain: /b+/,
	global: /b/g,
	sticky: /b/y,
	wide: /\u{1f600}/u,
	empty: /(?:)/,
};
for (const [name, pattern] of Object.entries(patterns))
	for (const text of ["abb", "b", "", "\u{1f600}", "é", 12, null])
		show(`test ${name} ${text}`, () => [onOne(test, pattern, text), pattern.lastIndex]);
show("test of nothing", () => on(test, /undefined/));
show("test of an object", () =>
	onOne(test, /own/, { toString: () => (traps.push("text"), "own") }),
);
show("test with an index to convert", () => {
	const pattern = /b/g;
	pattern.lastIndex = { valueOf: () => (traps.push("lastIndex"), 2) };
	return [onOne(test, pattern, "bab"), pattern.lastIndex, onOne(test, pattern, "bab")];
});
show("test on a frozen pattern", () => onOne(test, Object.freeze(/b/g), "b"));
show("test with another exec", () =>
	onOne(test, Object.assign(/a/, { exec: () => (traps.push("exec"), {}) }), "b"),
);
show("test on an object", () => onOne(test, { exec: () => null }, "b"));
show("test on text", () => onOne(test, "b", "b"));
show("traps of tests", () => traps);

const keyed = { one: 1 };
show("keys twice", () => [one(Object.keys, keyed), one(Object.keys, keyed)]);
show("keys are new", () => one(Object.keys, keyed) !== one(Object.keys, keyed));
keyed[7] = "index";
show("keys with an index", () => one(Object.keys, keyed));
Object.defineProperty(keyed, "hidden", { value: 1 });
delete keyed.one;
show("keys after a deletion", () => one(Object.keys, keyed));

for (const length of [
	0,
	3,
	20,
	-0,
	-1,
	2.5,
	2 ** 31,
	2 ** 32,
	NaN,
	"3",
	null,
	undefined,
	[1],
])
	show(`Array(${String(length)})`, () => {
		const made = one(Array, length);
		return [made.length, made.length < 50 ? made : "long"];
	});
show("Array()", () => none(Array));
show("Array(1, 2)", () => two(Array, 1, 2));
show("Array(1, 2, 3)", () => three(Array, 1, 2, 3));
show("Array of five", () => five(Array, 1, 2, 3, 4, 5));
show("new Array(4)", () => new (one((kind) => kind, Array))(4));
show("new Object(1)", () => typeof new (one((kind) => kind, Object))(1));
show("Object subclass", () => new (class extends Object {})(plain) === plain);

const converted = (value) => ({ valueOf: () => (traps.push("valueOf"), value) });
for (const code of [
	65,
	0x1f600,
	0x10ffff,
	0x110000,
	-1,
	1.5,
	"66",
	NaN,
	0xd83d,
	65536 + 66,
]) {
	show(`fromCharCode ${code}`, () => one(String.fromCharCode, code));
	show(`fromCodePoint ${code}`, () => one(String.fromCodePoint, code));
}
show("fromCharCode converted", () => one(String.fromCharCode, converted(67)));
show("fromCodePoint converted", () => one(String.fromCodePoint, converted(68)));
show("fromCharCode two", () => two(String.fromCharCode, 69, converted(70)));
show("fromCodePoint three", () => three(String.fromCodePoint, 71, 72, 73));
show("fromCharCode none", () => none(String.fromCharCode));
show("fromCodePoint symbol", () => one(String.fromCodePoint, Symbol("s")));

for (const base of [10, 1.5, -10, 2, 0, "10"])
	show(`powers of ${typeof base} ${base}`, () =>
		[-1, 0, 1, 9, 10, 15, 16, 22, 0.5, -0, "3", NaN, converted(2)].map((digits) =>
			two(Math.pow, base, digits),
		),
	);
show("power of one", () => one(Math.pow, 10));
show("power of three", () => three(Math.pow, 10, 3, 4));

for (let round = 0; round < 3; round++)
	show("revocable", () => {
		const { proxy, revoke } = two(Proxy.revocable, { kept: round }, {});
		const names = Object.getOwnPropertyNames(revoke);
		const named = [revoke.name, revoke.length, Object.hasOwn(revoke, "extra")];
		revoke.extra = round;
		const before = proxy.kept;
		revoke();
		revoke();
		return [names, named, before, typeof proxy];
	});
for (const [target, handler] of [
	[1, {}],
	[{}, null],
	[{}, undefined],
	[() => 7, { apply: () => 8 }],
])
	show(`revocable of ${typeof target} ${typeof handler}`, () =>
		two(Proxy.revocable, target, handler).proxy(),
	);
show("revocable of one", () => one(Proxy.revocable, {}));
show("revocable of three", () => three(Proxy.revocable, [5], {}, 1).proxy[0]);

const numberText = Number.prototype.toString;
for (const radix of [undefined, 10, 2, 16, 36, 1, 37, 0, 2.9, "8", NaN, null]) {
	show(`255 in ${String(radix)}`, () => call(numberText, 255, radix));
	show(`-0.5 in ${String(radix)}`, () => call(numberText, -0.5, radix));
}
show("toString of an object", () => call(numberText, {}, 10));
show("toString of a Number", () => call(numberText, Object(12), converted(2)));
show("toString without a radix", () => (1e21).toString() + (12).toString());

const substr = String.prototype.substr;
for (const [from, length] of [
	[1, 2],
	[-2, 5],
	[-9, 2],
	[4, -1],
	[9, 1],
	[1.9, 2.9],
	["1", "2"],
	[1, undefined],
	[converted(1), converted(3)],
])
	show(`substr ${typeof from} ${String(length)}`, () =>
		call(substr, "abcdef", from, length),
	);
show("substr of one", () => "abcdef".substr(3));
show("substr of two bytes", () => call(substr, "ab\u20accd", 1, 3));
show("substr of a number", () => call(substr, 12345, 1, 3));
show("substr of undefined", () => call(substr, undefined, 1, 3));

const methods = {
	shift: Array.prototype.shift,
	unshift: Array.prototype.unshift,
	push: Array.prototype.push,
};
const receivers = {
	values: () => [1, "two", { three: 3 }],
	empty: () => [],
	holes: () => [, 1, , 2],
	frozen: () => Object.freeze([1, 2]),
	frozenEmpty: () => Object.freeze([]),
	sealed: () => Object.seal([1, 2]),
	closed: () => Object.preventExtensions([1, 2]),
	fixed: () => Object.defineProperty([1, 2], "length", { writable: false }),
	readOnly: () => Object.defineProperty([1, 2], 0, { writable: false }),
	kept: () => Object.defineProperty([1, 2], 1, { configurable: false }),
	arrayLike: () => ({ length: 2, 0: "a", 1: "b" }),
	subclass: () => new (class extends Array {})(1, 2, 3),
	number: () => 1,
	nothing: () => undefined,
	full: () => Array.from({ length: 14 }, (_, index) => index),
};
for (const [method, run] of Object.entries(methods))
	for (const [name, make] of Object.entries(receivers))
		for (const args of [[], ["x"], ["x", "y"], ["x", "y", "z"]]) {
			const receiver = make();
			show(`${method} ${name} ${args.length}`, () => call(run, receiver, ...args));
			show("  after", () => [receiver, receiver?.length]);
		}

// Every number of slots that an Array can start with, past its first two vectors of its own.
for (let start = 0; start <= 16; start++) {
	const grown =
		start === 0 ? [] : Array.from({ length: start }, (_, index) => ({ index }));
	for (let index = start; index < 40; index++) grown.push({ index });
	const queue = [0, 1, 2, 3].slice(start % 4);
	for (let index = 4; index < 30; index++) {
		queue.push(index);
		if (index % 3 === 0) queue.shift();
	}
	show(`grown from ${start}`, () => [
		grown.length,
		grown.every((item, at) => item.index === at),
		queue,
	]);
}
// Arrays that live long enough to be old when they get young values.
const old = Array.from({ length: 200 }, () => []);
let churn = 0;
for (let turn = 0; turn < 40; turn++) {
	for (let index = 0; index < old.length; index++) {
		old[index].push({ turn, index });
		churn += `${turn}-${index}`.length;
	}
	for (let index = 0; index < 2000; index++) churn += [index, { index }].length;
}
show("old arrays", () => [
	churn,
	old.every(
		(items, index) =>
			items.length === 40 &&
			items.every((item, turn) => item.turn === turn && item.index === index),
	),
]);

const steps = (iterator, count) => Array.from({ length: count }, () => iterator.next());
show("next", () => steps([1, "b"][Symbol.iterator](), 4));
show("next of keys", () => steps(["a", "b"].keys(), 3));
show("next of entries", () => steps(["a", "b"].entries(), 3));
show("next of holes", () => steps([, 1][Symbol.iterator](), 3));
show("next of typed", () => steps(new Uint8Array([5])[Symbol.iterator](), 2));
show("next of text", () => steps("a\u{1f600}"[Symbol.iterator](), 3));
show("next while it grows", () => {
	const items = [1];
	const iterator = items[Symbol.iterator]();
	const seen = [iterator.next()];
	items.push(2);
	seen.push(iterator.next(), iterator.next());
	items.push(3);
	return [...seen, iterator.next()];
});
const arrayNext = [][Symbol.iterator]().next;
for (const [name, receiver] of Object.entries({
	map: new Map([[1, 2]])[Symbol.iterator](),
	object: {},
	nothing: undefined,
	arrayLike: Array.prototype.values.call({ length: 2, 1: "b" }),
}))
	show(`next on ${name}`, () => steps({ next: () => call(arrayNext, receiver) }, 3));

// A bound built-in function, and more arguments than a call passes in registers.
show("bound", () => [
	two(Math.max.bind(null, 1, 9), 3, 4),
	one(Array.of.bind(null, 1, 2, 3), 4),
	five(Array.of, 1, 2, 3, 4, 5),
	three(Object.defineProperty, {}, "x", { value: 1, enumerable: true }),
	one(Object.isFrozen.bind(null, 1), {}),
	none(Array.prototype.join.bind([1, 2], "-")),
]);
show("call and apply", () => [
	call(Function.prototype.call, Array.prototype.join, [1, 2], "+"),
	call(Function.prototype.apply, Math.max, null, [1, 5, 2]),
	one(
		Function.prototype.call.bind((value) => typeof value),
		undefined,
	),
]);
show("call of none", () => call(Function.prototype.call, undefined));
show("apply to none", () => none(Function.prototype.apply));

// The prototype rules what a hole reads, and where a new element goes.
Object.defineProperty(Array.prototype, 1, {
	configurable: true,
	get: () => (traps.push("get 1"), "inherited"),
	set: (value) => traps.push(`set 1 ${value}`),
});
traps.length = 0;
show("next over an inherited element", () => steps([0, , 2][Symbol.iterator](), 4));
show("push onto a setter", () => {
	const items = [0];
	return [call(methods.push, items, "new"), items.length, Object.keys(items)];
});
show("shift past a getter", () => {
	const items = [0, , 2];
	return [call(methods.shift, items), items.length, Object.keys(items)];
});
delete Array.prototype[1];
show("traps of the prototype", () => traps);

Object.defineProperty(Number.prototype, "toString", { value: () => "own" });
show("a replaced method", () => (5).toString(16));

console.log(lines.join("\n"));
