"use strict";

const results = {};
const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;

// Marked's delimiter scan: the element is compared with one-unit literals, and only
// a hit reads it again as a key, against a neighbour and against another literal.
function delimiters(text) {
	const last = { "*": -1, _: -1 };
	let tilde = -1;
	const hits = [];
	for (let index = 0; index < text.length; index++) {
		const unit = text[index];
		if (unit !== "*" && unit !== "_" && unit !== "~") continue;
		let end = index + 1;
		while (end < text.length && text[end] === unit) end++;
		if (unit === "~") tilde = index;
		else last[unit] = index;
		hits.push(unit + index + ":" + (end - index));
		index = end - 1;
	}
	return { hits: hits.join(","), last, tilde };
}

function equalAt(subject, index) {
	return [subject[index] === "a", subject[index] !== "a", subject[index] === "\u2019"];
}

// Called with strings only, so the test of the element needs no value.
function hasUnit(text, index) {
	if (text[index]) return "unit";
	return "nothing";
}

function countUnits(text) {
	let index = 0;
	while (text[index]) index++;
	return index;
}

function lacksUnit(text, index) {
	if (!text?.[index]) return "nothing";
	return text[index];
}

function wideUnits(text) {
	let quotes = 0;
	let ellipses = 0;
	let kelvin = 0;
	for (let index = 0; index < text.length; index++) {
		const unit = text[index];
		if (unit === "\u2019") quotes++;
		else if (unit === "\u2026") ellipses++;
		else if (unit === "\u212a") kelvin++;
	}
	return [quotes, ellipses, kelvin];
}

results["latin1 scan finds every delimiter run"] = delimiters(
	"a *b* __c__ ~~d~~ e\u00e9 ***f***_".repeat(3),
);
results["two-byte scan finds delimiters next to wide characters"] = delimiters(
	"\u2019*quote*\u2019 _\u2026_ ~\u212a~",
);

let rope = "";
for (let part = 0; part < 12; part++) rope += part % 3 === 0 ? "*x" : "y_" + part;
results["rope and slice subjects compare like flat strings"] = [
	delimiters(rope),
	delimiters(rope.slice(3, 20)),
	delimiters("\u2019" + "ab*c_d~".repeat(4)).hits,
];

results["wide literals compare beyond the cached Latin-1 units"] = wideUnits(
	"\u2019a\u2026b\u212ac\u2019\u2019".repeat(5),
);

results["out-of-range and negative indices read undefined"] = [
	equalAt("abc", 3),
	equalAt("abc", -1),
	equalAt("abc", 2 ** 31 - 1),
	equalAt("", 0),
];

results["non-integer keys read as property names"] = [
	equalAt("abc", 0.5),
	equalAt("abc", NaN),
	equalAt("abc", -0),
	equalAt("abc", 1),
];

results["arrays, array-likes and boxed strings answer through the element read"] = [
	equalAt(["a", "b"], 0),
	equalAt(["b", "\u2019"], 1),
	equalAt({ 0: "a", length: 1 }, 0),
	equalAt(new String("a"), 0),
	equalAt([new String("a")], 0),
];

results["every unit inside the string is truthy"] = [
	hasUnit("\0", 0),
	hasUnit("0", 0),
	hasUnit("\ud83d\ude00", 1),
	hasUnit(rope, 3),
	hasUnit(rope.slice(3, 20), 16),
	countUnits("a\0b"),
	countUnits("\u2019" + rope),
	lacksUnit("abc", 2),
];

function order(left, right) {
	return [left < right, left <= right, left > right, left >= right].map(Number).join("");
}

const ordered = [
	"",
	"a",
	"ab",
	"abcdefghijklmnop",
	"abcdefghijklmnoq",
	"b",
	"\u00e9",
	"\u00e9a",
	"\u2019",
	"\ud83d\ude00",
	rope,
	rope.slice(0, 1),
	rope.slice(3, 20),
	"10",
	"9",
];
results["strings order by their first different unit and then by length"] = ordered.map(
	(left) => ordered.map((right) => order(left, right)).join(" "),
);
results["a string orders as a number next to one"] = [
	order("10", 9),
	order(9, "10"),
	order("a", 1),
	order("", 0),
	order("2", { valueOf: () => "10" }),
];

results["a test outside the string finds nothing"] = [
	hasUnit("", 0),
	hasUnit("abc", 3),
	hasUnit("abc", -1),
	hasUnit("abc", 2 ** 31),
	hasUnit("abc", 0.5),
	hasUnit("abc", NaN),
	hasUnit("abc", -0),
	hasUnit("abc", "1"),
	hasUnit("abc", "length"),
	hasUnit("", "length"),
	lacksUnit("abc", 3),
	lacksUnit(undefined, 0),
	lacksUnit(null, 0),
];

const getterEvents = [];
Object.defineProperty(String.prototype, "3", {
	configurable: true,
	get() {
		getterEvents.push(typeof this === "string" ? "primitive" : typeof this);
		collect?.();
		return "a";
	},
});
Object.defineProperty(String.prototype, "-1", {
	configurable: true,
	get() {
		getterEvents.push("negative");
		return "\u2019";
	},
});
results["an inherited indexed getter answers out-of-range reads"] = [
	equalAt("abc", 3),
	equalAt("abcd", 3),
	equalAt("abc", -1),
	hasUnit("abc", 3),
	hasUnit("abcd", 3),
	hasUnit("abc", -1),
	getterEvents,
];
delete String.prototype["3"];
delete String.prototype["-1"];

Object.defineProperty(String.prototype, "9", {
	configurable: true,
	get() {
		throw new Error("getter for " + this.length);
	},
});
let thrown;
try {
	equalAt("abc", 9);
} catch (error) {
	thrown = error.message;
}
delete String.prototype["9"];
results["a throwing inherited getter propagates"] = thrown;

function elementsOf(subject) {
	const seen = [];
	for (let index = 0; index < subject.length; index++) {
		const unit = subject[index];
		if (unit === "x") continue;
		seen.push(typeof unit, unit, unit === subject[index], unit.length);
	}
	return seen;
}
results["compared elements are the same one-unit strings"] = [
	elementsOf("xa\u00ffx\u0100\u2019"),
	elementsOf("x\ud83d\ude00"),
];

function surrogates(subject) {
	return [subject[0] === "\ud83d", subject[1] === "\ude00", subject[0] === "a"];
}
results["surrogate halves compare as code units"] = surrogates("\ud83d\ude00");

function mixedReceivers(values) {
	const out = [];
	for (const value of values)
		out.push(value[0] === "*" ? 1 : value[0] === undefined ? 0 : 2);
	return out;
}
results["one site sees strings, arrays and primitives"] = mixedReceivers([
	"*a",
	["*"],
	"b",
	[],
	"",
	{ 0: "*" },
	7,
	true,
	"\u2019",
]);

function* unitsAcrossYields(subject) {
	const first = subject[0];
	yield first === "a";
	for (let index = 0; index < subject.length; index++) {
		const unit = subject[index];
		if (unit === "b") {
			yield index;
			if (unit === "b") yield subject[index + 1] === "c";
		}
	}
	return first === "a" ? "a" : "other";
}
function drain(generator) {
	const seen = [];
	for (;;) {
		const { value, done } = generator.next();
		seen.push(value);
		if (done) return seen;
	}
}
results["a unit compares the same after its function was suspended"] = [
	drain(unitsAcrossYields("abcb")),
	drain(unitsAcrossYields(["b", "x"])),
	drain(unitsAcrossYields("")),
];

function token(value) {
	switch (value) {
		case "\0":
			return "nul";
		case "a":
		case "b":
			return "letter";
		case "\u00e9":
			return "accent";
		case "ab":
			return "pair";
		case "\u2019":
			return "quote";
		case "\ud83d":
			return "high";
		case "\uffff":
			return "last";
		case "":
			return "empty";
		case "{":
			return "{";
		case "}":
			return "}";
		case "0":
			return "zero";
		case 0:
			return "number";
		case undefined:
			return "nothing";
		default:
			return "other";
	}
}

function tokensOf(subject, length = subject.length) {
	const seen = [];
	for (let index = 0; index < length; index++) seen.push(token(subject[index]));
	return seen;
}

// The same search inlined, on the element itself.
function braces(subject, length = subject.length) {
	let depth = 0;
	let others = 0;
	for (let index = 0; index < length; index++) {
		switch (subject[index]) {
			case "{":
			case "[":
			case "(":
			case "\u201c":
				depth++;
				break;
			case "}":
			case "]":
			case ")":
			case "\u201d":
				depth--;
				break;
			case "\\":
				index++;
				break;
			case "\n":
				return [depth, others, index];
			default:
				others++;
		}
	}
	return [depth, others];
}

const characters = [
	"\0",
	"a",
	"b",
	"\u00e9",
	"ab",
	"\u2019",
	"\ud83d",
	"\ud83d\ude00",
	"\uffff",
	"",
	"{",
	"}",
	"0",
	"c",
	"\u0161",
];
results["a switch over characters takes the case of each string"] = [
	characters.map(token),
	// A slice of one unit of a long string, flat and joined.
	characters.map((unit) => token((unit + "-".repeat(40)).slice(0, unit.length))),
	characters.map((unit) => token(("-".repeat(40) + unit).slice(40))),
];
results["a switch over characters takes no case of another value"] = [
	0,
	-0,
	97,
	-1,
	NaN,
	null,
	undefined,
	true,
	new String("a"),
	["a"],
	{ toString: () => "a" },
	Symbol("a"),
	97n,
].map(token);
results["a switch over elements takes the case of each element"] = [
	tokensOf("\0ab\u00e9{}0c"),
	tokensOf("\u2019a\ud83d\ude00\uffff", 7),
	tokensOf(rope),
	tokensOf(["a", "ab", "", "{", 0, null, ["a"], "\u2019"], 9),
	tokensOf(new String("ab{"), 4),
	tokensOf(7, 2),
];
results["a search over elements finds each character"] = [
	braces("{[(a)]\\}} b"),
	braces("\u201c{\u201d\u2019\n}"),
	braces("{" + rope + "(" + rope.slice(3, 20), 60),
	braces(["{", "{{", "[", 0, undefined, "\u201d", "\\", "}", "\n", "}"]),
];

function* tokensAcrossYields(subject) {
	for (let index = 0; index < subject.length; index++) {
		const unit = subject[index];
		if (unit === "a") yield 1;
		if (unit === "b") yield 2;
		if (unit === "\u2019" || unit === "a") yield unit;
	}
}
results["a character is told apart again after its function was suspended"] = [
	[...tokensAcrossYields("ab\u2019c")],
	[...tokensAcrossYields(["a", "ab", "b"])],
];

const nextToCharacters = (value) =>
	[
		value < "m",
		value <= "m",
		value > "m",
		value >= "m",
		"m" < value,
		"m" <= value,
		"m" > value,
		"m" >= value,
		value < "\u00ff",
		value < "\u0101",
		value > "\0",
	].map(Number);
results["a text orders next to a character by its first unit and then by length"] = [
	...["", "l", "m", "n", "M", "\0", "\u00e9", "\u00ff", "\u0100", "\ud83d"],
	...["ma", "lz", "mm", "abmc".slice(2, 3), rope.slice(3, 4), rope],
].map(nextToCharacters);
results["another value next to a character converts first"] = [
	...[5, NaN, null, undefined, true, 3n, ["m"], ["n", "o"], new String("m")],
	...[{ toString: () => "l" }, { valueOf: () => 109 }, { valueOf: () => "n" }],
].map(nextToCharacters);
results["a value that can't convert throws next to a character"] = [
	Symbol("m"),
	Object.create(null),
	{
		valueOf() {
			throw new RangeError("no value");
		},
	},
].map((value) => {
	try {
		return value < "m";
	} catch (error) {
		return error.constructor.name;
	}
});

console.log(
	JSON.stringify(results, (_key, value) => (value === undefined ? "undefined" : value)),
);
