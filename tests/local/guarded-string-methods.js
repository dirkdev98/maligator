"use strict";
// Each helper calls a method on a receiver it cannot see, so the call site guesses the
// builtin from its name and keeps the ordinary call for every other receiver.
const lower = (value) => value.toLowerCase();
const upper = (value) => value.toUpperCase();
const indexOf = (value, ...args) => value.indexOf(...args.slice(0, 2));
const find = (value, search) => value.indexOf(search);
const findFrom = (value, search, position) => value.indexOf(search, position);
const findLast = (value, search, position) => value.lastIndexOf(search, position);
const has = (value, search) => value.includes(search);
const starts = (value, search, position) => value.startsWith(search, position);
const ends = (value, search, position) => value.endsWith(search, position);
const cut = (value, start, end) => value.slice(start, end);
const cutFrom = (value, start) => value.slice(start);
const sub = (value, start, end) => value.substring(start, end);
const substr = (value, start, length) => value.substr(start, length);
const codePoint = (value, position) => value.codePointAt(position);
const codeUnit = (value, position) => String.prototype.charCodeAt.call(value, position);
const firstCodePoint = (value) => value.codePointAt();
const character = (value, position) => value.charAt(position);
const firstCharacter = (value) => value.charAt();
const relative = (value, position) => value.at(position);
const fromUnit = (...units) => String.fromCharCode(units[0]);
const fromUnits = (first, second) => String.fromCharCode(first, second);
const fromPoint = (...points) => String.fromCodePoint(points[0]);
const fromPoints = (first, second) => String.fromCodePoint(first, second);
const padStart = (value, length, filler) => value.padStart(length, filler);
const padEnd = (value, length, filler) => value.padEnd(length, filler);
const padSpaces = (value, length) => value.padEnd(length);
const padNothing = (value) => value.padStart();
const exec = (regexp, input) => regexp.exec(input);
const read = (store, key) => store.get(key);
const write = (store, key, value) => store.set(key, value);
const holds = (store, key) => store.has(key);

const lines = [];
function show(label, run) {
	try {
		const value = run();
		lines.push(`${label}: ${typeof value} ${JSON.stringify(value)}`);
	} catch (error) {
		lines.push(`${label}: threw ${error.constructor.name}`);
	}
}

const log = [];
show("code units", () => [
	codeUnit("é界", NaN),
	codeUnit("é界", 1.5),
	codeUnit("é界", Infinity),
]);
show("code unit coercion order", () => {
	const order = [];
	const result = codeUnit(
		{ toString: () => (order.push("receiver"), "xy") },
		{ valueOf: () => (order.push("position"), 1) },
	);
	return [result, order];
});
show("code unit symbol position", () => codeUnit("é", Symbol("position")));
const position = {
	valueOf() {
		log.push("position");
		return 1;
	},
};
const needle = {
	toString() {
		log.push("needle");
		return "b";
	},
};
const filler = {
	toString() {
		log.push("filler");
		return "-+";
	},
};
const width = {
	valueOf() {
		log.push("width");
		return 6;
	},
};
const lookalike = {
	toLowerCase: () => "own toLowerCase",
	toUpperCase: () => "own toUpperCase",
	indexOf: () => "own indexOf",
	lastIndexOf: () => "own lastIndexOf",
	includes: () => "own includes",
	startsWith: () => "own startsWith",
	endsWith: () => "own endsWith",
	slice: () => "own slice",
	substring: () => "own substring",
	substr: () => "own substr",
	codePointAt: () => "own codePointAt",
	charAt: () => "own charAt",
	padStart: () => "own padStart",
	padEnd: () => "own padEnd",
	exec: () => "own exec",
};

for (let round = 0; round < 3; round++) {
	show("lower string", () => lower("Content-Type"));
	show("lower non-ascii", () => lower("ÀÉÎ İ"));
	show("upper string", () => upper("straße"));
	show("lower built string", () => lower(`X-Round-${round}`));
	show("lower String object", () => lower(new String("ABC")));
	show("lower lookalike", () => lower(lookalike));
	show("lower number", () => lower(12));
	show("upper lookalike", () => upper(lookalike));
	show("upper null receiver", () => upper(null));
	show("indexOf string", () => find("text/html", "/"));
	show("indexOf missing", () => find("text", "/"));
	show("indexOf array", () => find(["a", "/", "b"], "/"));
	show("indexOf array string", () => find("a/b", "/"));
	show("indexOf number needle", () => find("a1b2", 2));
	show("indexOf position", () => findFrom("abcabc", "b", 2));
	show("indexOf NaN position", () => findFrom("abcabc", "b", NaN));
	show("indexOf object position", () => findFrom("abcabc", "b", position));
	show("indexOf object needle", () => find("abc", needle));
	show("indexOf symbol needle", () => find("abc", Symbol("b")));
	show("indexOf no arguments", () => indexOf("undefined!"));
	show("indexOf lookalike", () => find(lookalike, "x"));
	show("lastIndexOf", () => findLast("abcabc", "b"));
	show("lastIndexOf position", () => findLast("abcabc", "b", 3));
	show("lastIndexOf array", () => findLast([1, 2, 1], 1));
	show("lastIndexOf lookalike", () => findLast(lookalike, "x"));
	show("lastIndexOf undefined receiver", () => findLast(undefined, "x"));
	show("indexOf null receiver", () => find(null, "x"));
	show("includes string", () => has("abc", "c"));
	show("includes array", () => has([1, 2, 3], 2));
	show("includes regexp", () => has("abc", /b/));
	show("includes object needle", () => has("abc", needle));
	show("includes lookalike", () => has(lookalike, "x"));
	show("includes null receiver", () => has(null, "x"));
	show("startsWith", () => starts("abc", "b", 1));
	show("startsWith regexp", () => starts("abc", /a/));
	show("startsWith object position", () => starts("abc", "b", position));
	show("startsWith lookalike", () => starts(lookalike, "x"));
	show("startsWith undefined receiver", () => starts(undefined, "x"));
	show("endsWith", () => ends("abc", "b", 2));
	show("endsWith lookalike", () => ends(lookalike, "x"));
	show("endsWith null receiver", () => ends(null, "x"));
	show("slice", () => cut("Content-Type", 0, 7));
	show("slice negative", () => cut("Content-Type", -4));
	show("slice from", () => cutFrom("abcdef", 2));
	show("slice NaN", () => cut("abcdef", NaN, 3));
	show("slice string positions", () => cut("abcdef", "1", "3"));
	show("slice object position", () => cut("abcdef", position));
	show("slice array", () => cutFrom([1, 2, 3], 1));
	show("slice String object", () => cut(new String("abcdef"), 1, 3));
	show("slice lookalike", () => cut(lookalike, 1, 2));
	show("substring swapped", () => sub("abcdef", 4, 1));
	show("substring infinite", () => sub("abcdef", 2, Infinity));
	show("substring object position", () => sub("abcdef", position, 4));
	show("substring lookalike", () => sub(lookalike, 1, 2));
	show("substring undefined receiver", () => sub(undefined, 1, 2));
	show("substr", () => substr("abcdef", -3, 2));
	show("substr open", () => substr("abcdef", 2));
	show("substr lookalike", () => substr(lookalike, 1, 2));
	show("substr null receiver", () => substr(null, 1));
	show("slice null receiver", () => cut(null, 1));
	show("lower undefined receiver", () => lower(undefined));
	const astral = "a\u{1F680}b";
	const rope = `${"ab".repeat(40)}${round}\u{1F600}`;
	show("codePointAt pair", () => codePoint(astral, 1));
	show("codePointAt trail half", () => codePoint(astral, 2));
	show("codePointAt lone lead", () => codePoint("a\uD83D", 1));
	show("codePointAt fraction", () => codePoint("abc", 1.9));
	show("codePointAt negative", () => codePoint("abc", -1));
	show("codePointAt negative zero", () => codePoint("abc", -0));
	show("codePointAt NaN", () => codePoint("abc", NaN));
	show("codePointAt past end", () => codePoint("abc", 3));
	show("codePointAt infinite", () => codePoint("abc", Infinity));
	show("codePointAt string position", () => codePoint("abc", "2"));
	show("codePointAt object position", () => codePoint("abc", position));
	show("codePointAt symbol position", () => codePoint("abc", Symbol("1")));
	show("codePointAt absent", () => firstCodePoint("xyz"));
	show("codePointAt rope", () => codePoint(rope, 81));
	show("codePointAt String object", () => codePoint(new String("abc"), 1));
	show("codePointAt lookalike", () => codePoint(lookalike, 1));
	show("codePointAt number receiver", () => codePoint(12, 0));
	show("codePointAt null receiver", () => codePoint(null, 0));
	show("charAt lead half", () => character(astral, 1));
	show("charAt non-latin1", () => character("\u20ACuro", 0));
	show("charAt fraction", () => character("abc", 1.5));
	show("charAt negative", () => character("abc", -1));
	show("charAt NaN", () => character("abc", NaN));
	show("charAt past end", () => character("abc", 3));
	show("charAt object position", () => character("abc", position));
	show("charAt absent", () => firstCharacter("xyz"));
	show("charAt rope", () => character(rope, 80));
	const longRope = `${round}${"ab".repeat(200)}\u20AC`;
	show("characters of a long rope", () => [
		character(longRope, 0),
		character(longRope, 401),
		character(longRope, 402),
		relative(longRope, -1),
		relative(longRope, -403),
		codePoint(longRope, 401),
		codePoint(longRope, -1),
	]);
	show("charAt lookalike", () => character(lookalike, 1));
	show("charAt undefined receiver", () => character(undefined, 0));
	show("fromCharCode one unit", () =>
		[65, 233, 0x20ac, 65536 + 65, -1, 65.9, NaN, "66", undefined].map(fromUnit),
	);
	show("fromCharCode two units", () => fromUnits(0xd83d, 0xde00));
	show("fromCharCode symbol", () => fromUnit(Symbol("unit")));
	show("fromCodePoint one point", () =>
		[65, 233, 0x20ac, 0xd83d, 0xffff, 0x10000, 0x1f600, 0x10ffff, "66"].map(fromPoint),
	);
	show("fromCodePoint two points", () => fromPoints(0x1f600, 65));
	for (const point of [-1, 0x110000, 1.5, NaN, undefined])
		show(`fromCodePoint ${point}`, () => fromPoint(point));
	show("padEnd already wide", () => padEnd("aba", 3, "ab"));
	show("padEnd lone surrogate already wide", () => padEnd("a\uD800a", 3, "ab"));
	show("padStart digits", () => padStart(String(round + 7), 4, "0"));
	show("padEnd repeated filler", () => padEnd("ab", 7, "xyz"));
	show("padStart two-byte filler", () => padStart("ab", 5, "\u20AC"));
	show("padEnd two-byte receiver", () => padEnd("\u20ACuro", 6, "!"));
	show("padStart lone surrogate filler", () => padStart("a", 3, "\uDC00"));
	show("padEnd rope", () => padEnd(rope, 90, "."));
	show("padEnd default filler", () => padSpaces("ab", 4));
	show("padStart absent", () => padNothing("ab"));
	show("padEnd empty filler", () => padEnd("ab", 9, ""));
	show("padEnd fraction", () => padEnd("ab", 4.9, "."));
	show("padEnd negative", () => padEnd("ab", -4, "."));
	show("padEnd NaN", () => padEnd("ab", NaN, "."));
	show("padEnd infinite", () => padEnd("ab", Infinity, "."));
	show("padEnd infinite empty filler", () => padEnd("ab", Infinity, ""));
	show("padEnd string length", () => padEnd("ab", "4", "."));
	show("padEnd object length", () => padEnd("ab", width, "."));
	show("padEnd object filler", () => padEnd("ab", 5, filler));
	show("padEnd object filler unused", () => padEnd("abc", 2, filler));
	show("padEnd symbol filler", () => padEnd("ab", 4, Symbol("x")));
	show("padEnd symbol filler unused", () => padEnd("ab", 1, Symbol("x")));
	show("padStart symbol length", () => padStart("ab", Symbol("4"), "."));
	show("padStart String object", () => padStart(new String("ab"), 4, "."));
	show("padStart number receiver", () => padStart(12, 4, "0"));
	show("padEnd lookalike", () => padEnd(lookalike, 4, "."));
	show("padStart lookalike", () => padStart(lookalike, 4, "."));
	show("padEnd null receiver", () => padEnd(null, 4, "."));

	const global = /a(\d)/g;
	show("exec global 1", () => exec(global, "a1 a2"));
	show("exec global lastIndex", () => global.lastIndex);
	show("exec global 2", () => exec(global, "a1 a2"));
	show("exec global 3", () => exec(global, "a1 a2"));
	const sticky = /b/y;
	sticky.lastIndex = 1;
	show("exec sticky", () => exec(sticky, "ab"));
	show("exec sticky miss", () => exec(sticky, "ab"));
	show("exec coerced input", () => exec(/(\d+)/, { toString: () => "x42" }));
	show("exec null input", () => exec(/nu(ll)/, null));
	const named = /(?<word>\w+)-(?<n>\d+)/;
	show("exec groups", () => exec(named, "abc-12").groups);
	show("exec lookalike", () => exec(lookalike, "x"));
	const own = /x/;
	own.exec = () => "own exec property";
	show("exec own property", () => exec(own, "x"));
	show("exec non-regexp", () => exec({ exec: RegExp.prototype.exec }, "x"));

	class Store {
		#values = new Map();
		get(key) {
			return `store get ${key}`;
		}
		set(key, value) {
			this.#values.set(key, value);
			return `store set ${key}`;
		}
		has(key) {
			return this.#values.has(key) ? "store has" : "store lacks";
		}
	}
	const store = new Store();
	const channel = {
		get: (key) => `channel get ${key}`,
		set: (key) => `channel set ${key}`,
		has: (key) => `channel has ${key}`,
	};
	const map = new Map();
	for (const target of [store, channel, map, new WeakMap(), new Set()]) {
		const key = target instanceof WeakMap ? store : "k";
		show(`set ${target.constructor.name}`, () =>
			target instanceof Set ? target.add(key).size : write(target, key, 1) === target,
		);
		if (!(target instanceof Set))
			show(`get ${target.constructor.name}`, () => read(target, key));
		show(`has ${target.constructor.name}`, () => holds(target, key));
	}
	if (round === 1 && process.env.GUARDED_STRING_PATCH === "1") {
		const original = String.prototype.toLowerCase;
		String.prototype.toLowerCase = function () {
			return `patched ${original.call(this)}`;
		};
		String.prototype.toUpperCase = () => "patched toUpperCase";
		String.prototype.indexOf = () => "patched indexOf";
		String.prototype.lastIndexOf = () => "patched lastIndexOf";
		String.prototype.includes = () => "patched includes";
		String.prototype.startsWith = () => "patched startsWith";
		String.prototype.endsWith = () => "patched endsWith";
		String.prototype.slice = () => "patched slice";
		String.prototype.substring = () => "patched substring";
		String.prototype.substr = () => "patched substr";
		String.prototype.codePointAt = () => "patched codePointAt";
		String.prototype.charAt = () => "patched charAt";
		String.prototype.padStart = () => "patched padStart";
		String.prototype.padEnd = () => "patched padEnd";
		RegExp.prototype.exec = () => null;
	}
}
lines.push(log.join(","));
console.log(lines.join("\n"));
