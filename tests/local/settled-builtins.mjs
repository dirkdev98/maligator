// Calls of built-in functions with every kind of operand, in code that may skip the read of
// the function, and next to objects of the program that have members of the same names.

function show(name, run) {
	let answer;
	try {
		const value = run();
		answer =
			typeof value === "string" || Array.isArray(value)
				? JSON.stringify(value)
				: Object.is(value, -0)
					? "-0"
					: String(value);
	} catch (error) {
		answer = error.name;
	}
	console.log(`${name}: ${answer}`);
}

const revoked = Proxy.revocable([], {});
revoked.revoke();
const order = [];
const ordered = (name, value) => ({
	valueOf() {
		order.push(name);
		return value;
	},
});
const throwing = {
	valueOf() {
		throw new RangeError("no number");
	},
};
const operands = {
	zero: 0,
	negativeZero: -0,
	nan: NaN,
	one: 1,
	fraction: -2.5,
	infinite: -Infinity,
	wide: 2 ** 32 + 5,
	huge: -1e300,
	text: "12",
	word: "x",
	null: null,
	undefined,
	true: true,
	array: [3],
	proxied: new Proxy([], {}),
	twice: new Proxy(new Proxy([], {}), {}),
	object: {},
	revoked: revoked.proxy,
	derived: new (class Rows extends Array {})(),
	typed: new Uint8Array(1),
	function: () => 1,
	symbol: Symbol("s"),
	bigint: 3n,
	converted: ordered("converted", -4),
	throwing,
};

/** The digits that every mathematical library agrees on. */
const rounded = (value) => Number(value.toPrecision(12));

const settled = {
	isArray: (x) => Array.isArray(x),
	branch: (x) => (Array.isArray(x) ? "array" : "other"),
	opposite: (x) => (!Array.isArray(x) ? "other" : "array"),
	unread: (x) => {
		Array.isArray(x);
		return "unread";
	},
	sign: (x) => Math.sign(x),
	imul: (x) => Math.imul(x, 7),
	imulRight: (x) => Math.imul(0x7fffffff, x),
	imulOne: (x) => Math.imul(x),
	abs: (x) => Math.abs(x),
	max: (x) => Math.max(x, -3),
	round: (x) => Math.round(x),
	clz32: (x) => Math.clz32(x),
	clz32Bits: (x) => (Math.clz32(x) << 26) | 1,
	fround: (x) => Math.fround(x),
	f16round: (x) => Math.f16round(x),
	isSafeInteger: (x) => Number.isSafeInteger(x),
	safeBranch: (x) => (Number.isSafeInteger(x) ? "safe" : "other"),
	power: (x) => Math.pow(x, 3),
	exponent: (x) => Math.pow(2, x),
	square: (x) => x ** 2,
	squarePower: (x) => Math.pow(x, 2),
	hypot: (x) => rounded(Math.hypot(x, 3)),
	atan2: (x) => rounded(Math.atan2(x, 2)),
	cbrt: (x) => rounded(Math.cbrt(x)),
	exp: (x) => rounded(Math.exp(x)),
	expm1: (x) => rounded(Math.expm1(x)),
	log: (x) => rounded(Math.log(x)),
	log1p: (x) => rounded(Math.log1p(x)),
	log10: (x) => rounded(Math.log10(x)),
	log2: (x) => rounded(Math.log2(x)),
	sin: (x) => rounded(Math.sin(x)),
	cos: (x) => rounded(Math.cos(x)),
	tan: (x) => rounded(Math.tan(x)),
	asin: (x) => rounded(Math.asin(x)),
	acos: (x) => rounded(Math.acos(x)),
	atan: (x) => rounded(Math.atan(x)),
	sinh: (x) => rounded(Math.sinh(x)),
	cosh: (x) => rounded(Math.cosh(x)),
	tanh: (x) => rounded(Math.tanh(x)),
	asinh: (x) => rounded(Math.asinh(x)),
	acosh: (x) => rounded(Math.acosh(x)),
	atanh: (x) => rounded(Math.atanh(x)),
};
for (const [name, call] of Object.entries(settled))
	for (const [kind, operand] of Object.entries(operands))
		show(`${name} ${kind}`, () => call(operand));

show("no argument", () => [Array.isArray(), Math.sign(), Math.imul(), Math.max()]);
show("no argument of a Number", () => [
	Math.clz32(),
	String(Math.fround()),
	Number.isSafeInteger(),
	Math.hypot(),
	String(Math.pow(2)),
	String(Math.sin()),
]);
show("further arguments", () => [Array.isArray(1, []), Math.sign(-1, throwing)]);
show("further arguments of a Number", () => [
	Math.clz32(1, throwing),
	Math.pow(3, 2, throwing),
	Number.isSafeInteger(1, throwing),
]);
order.length = 0;
show("order", () => Math.imul(ordered("left", 3), ordered("right", "5")));
show("order of a power", () => Math.pow(ordered("base", 3), ordered("exponent", "5")));
show("order of a length", () =>
	Math.hypot(ordered("a", 3), ordered("b", 4), ordered("c", 0)),
);
show("a square converts once", () => ordered("squared", 3) ** 2);
console.log(order.join());

// Where a Number stops being an integer, safe or of single precision.
const edges = new Float64Array([
	2 ** 53 - 1,
	2 ** 53,
	-(2 ** 53 - 1),
	-(2 ** 53),
	2 ** 53 - 0.5,
	2 ** 52 + 0.5,
	0.5,
	-0,
	NaN,
	Infinity,
	16777217,
	0.1,
	1e-46,
	3.4028235677973366e38,
	3.4028235677973362e38,
	65519.99,
	65520,
	2 ** 31,
	-(2 ** 31),
	2 ** 32,
	2 ** 32 - 1,
	-1,
	-0.5,
	94906267,
	1.0000000000000002,
	1e200,
	-1e-200,
]);
for (const edge of edges) {
	const single = Math.fround(edge);
	const zeros = Math.clz32(edge);
	const square = edge ** 2;
	show(`edge ${edge}`, () => [
		single,
		String(single * 3),
		String(Math.f16round(edge)),
		zeros,
		(zeros + 1) << 1,
		String(square),
		Object.is(Math.pow(edge, 2), square),
		Object.is(Math.pow(edge, 1 + zeros / zeros), Math.pow(edge, zeros === 0 ? NaN : 2)),
		Number.isSafeInteger(edge),
		Number.isSafeInteger(edge) ? "safe" : "other",
	]);
}
show("literals", () => [
	Math.pow(2, 53),
	Math.clz32(255),
	Math.fround(0.1),
	Number.isSafeInteger(2 ** 53),
	(-3) ** 2,
	rounded(Math.sin(1)),
]);
show("a bigint has no number's power", () => settled.squarePower(2n));
show("a square of a bigint", () => ((x) => x ** 2n)(-3n));

{
	const Math = { imul: () => "local imul", sign: () => "local sign" };
	const Array = { isArray: () => "local isArray" };
	show("shadowed by a block", () => Math.imul(2, 3) + Math.sign(2) + Array.isArray(1));
}
show("shadowed by a class's own name", () => {
	const Named = class Math {
		static imul() {
			return "static";
		}
		static call() {
			return Math.imul(1, 2);
		}
	};
	return Named.call();
});
show("shadowed by a function's own name", () =>
	(function Array() {
		return typeof Array.isArray;
	})(),
);

// Methods of strings, called on strings and on everything else.
const methods = {
	at: (s, a) => s.at(a),
	charAt: (s, a) => s.charAt(a),
	charCodeAt: (s, a) => s.charCodeAt(a),
	codePointAt: (s, a) => s.codePointAt(a),
	endsWith: (s, a, b) => s.endsWith(a, b),
	includes: (s, a) => s.includes(a),
	indexOf: (s, a, b) => s.indexOf(a, b),
	padStart: (s, a, b) => s.padStart(a, b),
	repeat: (s, a) => s.repeat(a),
	replace: (s, a, b) => s.replace(a, b),
	slice: (s, a, b) => s.slice(a, b),
	split: (s, a, b) => s.split(a, b),
	startsWith: (s, a, b) => s.startsWith(a, b),
	toString: (s) => s.toString(),
	trim: (s) => s.trim(),
};
const rope = "ab".repeat(20) + String.fromCharCode(0x20ac) + "tail".repeat(9);
const own = {
	charCodeAt(...given) {
		return [this === own, given.length];
	},
	slice(from) {
		return `own ${from}`;
	},
	toString: () => "own text",
	at: 5,
};
const receivers = {
	short: "abcb",
	empty: "",
	rope,
	part: rope.slice(3, 60),
	latinPart: "the lantern coast at noon".slice(4, 23),
	wide: " é€\u{1f600}x ",
	own,
	array: ["a", "b", "c"],
	boxed: new String("xbz"),
	number: 5,
	undefined,
	null: null,
	symbol: Symbol("a"),
	bigint: 12n,
};
const argumentLists = [
	[],
	[1, 3],
	[-1],
	[1.5],
	[2 ** 32],
	["b", "Q"],
	["1"],
	[/b/g, (found) => found + found],
	[ordered("argument", 1)],
	[throwing],
	[Symbol("k")],
	[{ [Symbol.replace]: () => "replaced", [Symbol.split]: () => "split" }],
];
for (const [name, call] of Object.entries(methods))
	for (const [kind, receiver] of Object.entries(receivers))
		argumentLists.forEach((list, index) =>
			show(`${name} ${kind} ${index}`, () => call(receiver, list[0], list[1])),
		);

order.length = 0;
const lazy = {
	get charCodeAt() {
		order.push("read");
		return () => 7;
	},
};
show("the method is read before the arguments", () => {
	return lazy.charCodeAt((order.push("argument"), 1));
});
console.log(order.join());
show("a missing receiver throws before the arguments", () => {
	let evaluated = 0;
	try {
		undefined.charCodeAt(evaluated++);
	} catch (error) {
		return [error.name, evaluated];
	}
});
show("a method that is also read", () => {
	const text = String(rope);
	const cut = text.slice(1, 3);
	const { slice } = text;
	return [cut, text.slice === String.prototype.slice, slice.call("text", 2)];
});
show("an optional method", () => ["abc".charCodeAt?.(1), "abc".missing?.(1)]);
(async (text) => {
	const later = text.slice(await 1) + text.charCodeAt(await 2);
	console.log("across a suspension", later);
})("hello");

const shared = { id: 1 };
const keys = [
	0,
	-0,
	NaN,
	1,
	1.5,
	2 ** 40,
	String(rope),
	"a" + String(rope),
	shared,
	{},
	undefined,
	null,
	7n,
	Symbol.iterator,
];
const filled = [
	0,
	NaN,
	1,
	1.5,
	2 ** 40,
	String(rope),
	shared,
	undefined,
	7n,
	Symbol.iterator,
];
const lookups = {
	map: new Map(filled.map((key, index) => [key, index])),
	numbers: new Map([
		[0, "zero"],
		[1, "one"],
	]),
	texts: new Map([[String(rope), "rope"]]),
	emptyMap: new Map(),
	derivedMap: new (class Counting extends Map {
		get(key) {
			return ["counted", super.get(key)];
		}
	})([[1, 2]]),
	ownGet: Object.assign(new Map([[1, 2]]), { get: () => "own" }),
	set: new Set(filled),
	emptySet: new Set(),
	weakMap: new WeakMap([[shared, "weak"]]),
	weakSet: new WeakSet([shared]),
	parameters: new URLSearchParams("1=one&null=none"),
	plain: { get: (key) => typeof key, has: (key) => typeof key },
	borrowed: { get: Map.prototype.get, has: Set.prototype.has },
	swapped: Object.assign(new Set([1]), {
		get: Map.prototype.get,
		has: Map.prototype.has,
	}),
	proxied: new Proxy(new Map([[1, 2]]), {}),
	array: [],
};
const get = (from, key) => from.get(key);
const has = (from, key) => from.has(key);
for (const [name, from] of Object.entries(lookups))
	keys.forEach((key, index) => {
		if (name === "parameters" && typeof key === "symbol") return;
		show(`get ${name} ${index}`, () => get(from, key));
		show(`has ${name} ${index}`, () => has(from, key));
	});
show("a missing key and more arguments", () => [
	lookups.map.has(),
	lookups.map.get(),
	lookups.map.get(1, 2),
]);

const units = (text) => {
	const found = [];
	for (let at = 0; at <= text.length; at++)
		found.push(text.charCodeAt(at), text[at] === "n");
	return found;
};
let built = "";
for (let index = 0; index < 40; index++) built += `n${index}`;
const latin = built;
built += "\u20ac";
for (const [name, text] of Object.entries({
	latin,
	built,
	part: latin.slice(9, 40),
	wide: built.slice(30),
}))
	show(`units ${name}`, () => units(text));

const Shadowing = class Array {
	constructor(...values) {
		this.answers = values.map(() => 0);
		this.own = Array.isArray(values);
	}
	static isArray() {
		return "own";
	}
	static ask(value) {
		return Array.isArray(value);
	}
};
show("a class with the name of a global", () => [
	new Shadowing(1).own,
	Shadowing.ask([]),
]);
show("fresh values", () => {
	const rest = (...values) => Array.isArray(values);
	return [[], [1], {}, () => 1, `${rope}`].map(Array.isArray).concat(
		Array.isArray([]),
		Array.isArray([1]),
		Array.isArray({}),
		Array.isArray(() => 1),
		Array.isArray("text"),
		rest(1),
	);
});

// The prototype of every kind of object, by its identity.
class Parent {}
class Child extends Parent {
	field = 1;
}
const grown = Object.assign(
	Object.create(Child.prototype),
	...Array.from({ length: 40 }, (_, at) => ({ [`g${at}`]: at })),
);
const passed = new Proxy({}, { getPrototypeOf: () => Child.prototype });
const prototypes = {
	literal: [{ a: 1 }, Object.prototype],
	bare: [Object.create(null), null],
	root: [Object.prototype, null],
	instance: [new Child(), Child.prototype],
	grown: [grown, Child.prototype],
	parent: [Child.prototype, Parent.prototype],
	class: [Child, Parent],
	baseClass: [Parent, Function.prototype],
	bound: [Child.bind(null), Parent],
	native: [Map, Function.prototype],
	generator: [function* () {}, Object.getPrototypeOf(function* () {})],
	array: [[1], Array.prototype],
	belowArray: [Object.create(operands.array), operands.array],
	derivedArray: [operands.derived, operands.derived.constructor.prototype],
	date: [new Date(0), Date.prototype],
	typed: [new Uint8Array(1), Uint8Array.prototype],
	proxied: [new Proxy([], {}), Array.prototype],
	trapped: [passed, Child.prototype],
	belowProxy: [Object.create(passed), passed],
	text: ["text", String.prototype],
	number: [1, Number.prototype],
	revoked: [revoked.proxy, null],
	undefined: [undefined, null],
};
for (const [kind, [value, expected]] of Object.entries(prototypes))
	show(`prototype ${kind}`, () => {
		const found = Object.getPrototypeOf(value);
		return [found === expected, typeof found, Array.isArray(found)];
	});
show("a prototype that changes", () => {
	const moving = { own: 1 };
	return [Child.prototype, Child, null, [], passed].map((next) => {
		Object.setPrototypeOf(moving, next);
		return Object.getPrototypeOf(moving) === next;
	});
});
