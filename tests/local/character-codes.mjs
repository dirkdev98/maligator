// Codes of characters as the numbers of a scanner, up to and past the end of the text.
const seen = [];
function words(text) {
	const found = [];
	let at = 0;
	let code = text.charCodeAt(at);
	while (code === code) {
		const start = at;
		while (code > 96 && code < 123) code = text.charCodeAt(++at);
		if (at > start) found.push(text.slice(start, at));
		else code = text.charCodeAt(++at);
	}
	return `${found} until ${at} ${code}`;
}
function pointAt(text, at) {
	const high = text.charCodeAt(at);
	if ((high & 0xfc00) !== 0xd800) return high;
	const low = text.charCodeAt(at + 1);
	return (low & 0xfc00) === 0xdc00
		? ((high & 0x3ff) << 10) + (low & 0x3ff) + 0x10000
		: high;
}
function hash(text, turns) {
	let result = 7;
	for (let at = 0; at < turns; at++)
		result = (Math.imul(result, 31) + text.charCodeAt(at)) | 0;
	return result;
}
const texts = [
	"",
	"one two  three",
	"ends with a word",
	"héé \u0100bc",
	"\ud83d\ude00 split \ud83d",
	"the lantern coast at noon".slice(4, 17),
	"left " + "right ".repeat(9),
];
for (let round = 0; round < 3; round++)
	for (const text of texts) {
		seen.push(words(text), hash(text, text.length), hash(text, text.length + 2));
		for (const at of [0, 1, text.length - 1, text.length, -1, -0, 0.9, "1", undefined])
			seen.push(pointAt(text, at));
	}
// Arithmetic that shows whether a missing character is NaN.
const sums = (text, at) => [
	text.charCodeAt(at) + 1,
	-text.charCodeAt(at),
	text.charCodeAt(at) * 70000,
	text.charCodeAt(at) | 0,
	text.charCodeAt(at) >>> 0,
	`${text.charCodeAt(at)}`,
	text.charCodeAt(at) || "none",
	text.charCodeAt(at) < 200,
	Object.is(text.charCodeAt(at), Number.NaN),
];
for (const text of texts) for (let at = -1; at < 4; at++) seen.push(sums(text, at));
// The same reads of what isn't a string.
class Text extends String {
	charCodeAt(at) {
		return super.charCodeAt(at) + 0.5;
	}
}
const others = [
	new String("wrapped"),
	new Text("own"),
	{ charCodeAt: (at) => `any ${at}` },
	{ charCodeAt: (at) => (at > 3 ? Number.NaN : at) },
	null,
	12,
];
for (const other of others)
	for (const read of [
		(text) => sums(text, 1),
		(text) => hash(text, 3),
		(text) => pointAt(text, 0),
	])
		try {
			seen.push(read(other));
		} catch (error) {
			seen.push(error.constructor.name);
		}
// What the receiver and the position do happens once.
let asked = 0;
const position = { valueOf: () => (asked++, 2) };
seen.push(sums("abcd", position), asked);
function* codes(text) {
	for (let at = 0; at <= text.length; at++) yield text.charCodeAt(at) - 1;
}
seen.push([...codes("gén")]);
// The method by itself, called on a receiver that can be anything.
const codeAt = String.prototype.charCodeAt;
const reader = () => {
	const codeAt = String.prototype.charCodeAt;
	return (text, at) => codeAt.call(text, at);
};
const receivers = [
	"text",
	new String("wrapped"),
	1234,
	["list", "of"],
	{ toString: () => "own text" },
	null,
	undefined,
	Symbol("none"),
];
for (const receiver of receivers)
	for (const at of [
		0,
		3,
		40,
		-1,
		1.5,
		"2",
		undefined,
		{ valueOf: () => (asked++, 1) },
		2n,
	])
		for (const read of [
			(text, at) => String.prototype.charCodeAt.call(text, at),
			(text, at) => codeAt.call(text, at),
			reader(),
			(text, at) => codeAt.apply(text, [at]),
			(text) => codeAt.call(text),
			(text, at) => (codeAt.call(text, at) * 33) ^ 5,
		])
			try {
				seen.push(`${read(receiver, at)} ${asked}`);
			} catch (error) {
				seen.push(error.constructor.name);
			}
/** Hashes the words of a text from its end, with the last turns past its start. */
function hashesFromEnd(text, past) {
	const found = [];
	let hash = 5381;
	for (let at = text.length - 1; at >= -past; at -= 1) {
		const code = codeAt.call(text, at);
		if (code === 32) {
			found.push(hash >>> 0);
			hash = 5381;
		} else hash = (hash * 33) ^ code;
	}
	return [...found, hash >>> 0];
}
for (const text of [...texts, ["one", "two"], { length: 3 }, { length: 2.5 }])
	seen.push(hashesFromEnd(text, 0), hashesFromEnd(text, 2));
// Texts in every form that the runtime keeps them in, each read from both sides of its ends.
const joined = (left, right) => left + right;
const long = "a long text that no cell has room for, ".repeat(3);
const wide = "één lange tekst met \u0416 en \ud83d\ude00 erin, ".repeat(3);
let grown = "";
for (let at = 0; at < 90; at++) grown += String.fromCharCode(97 + (at % 26));
let grownWide = "";
for (let at = 0; at < 90; at++) grownWide += String.fromCharCode(1040 + (at % 32));
const forms = {
	inline: "short",
	inlineWide: "\u0416\u0417",
	long,
	wide,
	slice: long.slice(5, 70),
	sliceOfSlice: long.slice(5, 90).slice(3, 60).slice(1),
	wideSlice: wide.slice(5, 70),
	wideSliceOfSlice: wide.slice(5, 90).slice(3, 60).slice(1),
	narrowPartOfWide: wide.slice(1, 15),
	grown,
	grownWide,
	sliceOfGrown: grown.slice(10, 60),
};
const ropes = {
	rope: () => joined(long, long),
	wideRope: () => joined(long, wide),
	sliceOfRope: () => joined(long, long).slice(3, 200),
	ropeOfRopes: () => joined(joined(long, grown), joined(wide, grownWide)),
};
function around(text) {
	const units = [];
	for (const at of [-1, 0, 1, 2, text.length - 2, text.length - 1, text.length, 2 ** 31])
		units.push(text.charCodeAt(at), text[at], text[at] === "a", codeAt.call(text, at));
	return units;
}
for (const [form, text] of Object.entries(forms)) seen.push(form, around(text));
for (const [form, make] of Object.entries(ropes)) {
	seen.push(form, around(make()));
	// The first read puts the units of a rope in one place, for the ones that follow.
	const text = make();
	seen.push(hash(text, text.length), hash(text, text.length + 1));
}
// A text whose units get wider, or move, between two reads of it.
function readsAround(text, change) {
	const before = text.charCodeAt(1);
	change(text);
	return [before, text.charCodeAt(1), text.charCodeAt(text.length - 1), text[2]];
}
for (const text of [forms.inline, grown, long.slice(7), joined(long, grown)])
	for (const change of [
		(text) => text.normalize("NFD"),
		(text) => Buffer.from(text, "utf16le").length,
		(text) => `${text}\u0416`.charCodeAt(text.length),
		(text) => new Map([[text, 1]]).has(text),
		(text) => text.replace(/[a-c]/gu, "\u0416"),
	])
		seen.push(readsAround(text, change));
// What a call says about a receiver without the method, and about one with another method.
const calls = {
	code: (text, at) => text.charCodeAt(at),
	codeWithPlace: (text, at) => text.charCodeAt(at + 1) | 0,
	codeInCondition: (text) => (text.charCodeAt(0) === 97 ? "a" : "other"),
};
for (const receiver of [null, undefined, 7, {}, [], { charCodeAt: 4 }, Symbol.iterator])
	for (const [name, call] of Object.entries(calls))
		try {
			seen.push(`${name} ${call(receiver, 0)}`);
		} catch (error) {
			seen.push(`${name} ${error.name}: ${error.message}`);
		}
// The method is read before its arguments, and once.
const order = [];
const watched = {
	get charCodeAt() {
		order.push("method");
		return function (at) {
			order.push(this === watched, at);
			return 5;
		};
	},
};
const place = () => (order.push("place"), 1);
seen.push(watched.charCodeAt(place()), watched.charCodeAt(3), order);
// The characters of codes, from what is one unit to what is no code at all.
const given = [
	65,
	0,
	127,
	255,
	256,
	0x416,
	0xd83d,
	0xffff,
	0x10000,
	0x10041,
	0x1f600,
	0x110000,
	-1,
	-0,
	65.9,
	1e21,
	Number.NaN,
	Infinity,
	"66",
	"",
	null,
	undefined,
	true,
	[67],
	[1, 2],
	1n,
	{ valueOf: () => (asked++, 68) },
	Symbol("code"),
];
const { fromCharCode, fromCodePoint } = String;
const many = Array.from({ length: 16 }, (_, at) => 97 + at);
const makers = {
	unit: (code) => String.fromCharCode(code),
	point: (code) => String.fromCodePoint(code),
	twoUnits: (code) => String.fromCharCode(code, 97),
	twoPoints: (code) => String.fromCodePoint(97, code),
	severalUnits: (code) => String.fromCharCode(200, code, 65, code, 97),
	sixteenUnits: (code) => String.fromCharCode(...many.slice(1), code),
	moreUnits: (code) => String.fromCharCode(...many, code),
	sixteenPoints: (code) => String.fromCodePoint(code, ...many.slice(1)),
	noUnits: () => String.fromCharCode(),
	noPoints: () => String.fromCodePoint(),
	ownUnit: (code) => fromCharCode(code),
	ownPoint: (code) => fromCodePoint(code),
	calledUnit: (code) => String.fromCharCode.call(null, code),
	appliedPoint: (code) => String.fromCodePoint.apply(undefined, [code, 98]),
	mappedUnits: (code) => [code, 99].map((each) => String.fromCharCode(each)).join("|"),
	maskedUnit: (code) => String.fromCharCode(code & 255),
	halfUnit: (code) => String.fromCharCode(code / 2),
	comparedUnit: (code) => String.fromCharCode(code) === "A",
};
const shown = (text) =>
	typeof text === "string"
		? `${text.length}:${Array.from({ length: text.length }, (_, at) => text.charCodeAt(at))}`
		: text;
for (const code of given)
	for (const [name, make] of Object.entries(makers))
		try {
			seen.push(`${name} ${shown(make(code))} ${asked}`);
		} catch (error) {
			seen.push(`${name} ${error.name} ${asked}`);
		}
/** A text from the code points of another one, which a pair of units gives one of. */
function copied(text) {
	let made = "";
	for (let at = 0; at < text.length; at++) {
		const point = text.codePointAt(at);
		made += String.fromCodePoint(point);
		if (point > 0xffff) at++;
	}
	return made;
}
for (const text of [...texts, ...Object.values(forms)]) seen.push(copied(text) === text);
// A getter that makes garbage, on an object and with a place that only the call has.
class Reader {
	constructor(from) {
		this.from = [from];
	}
	get charCodeAt() {
		const made = [];
		for (let count = 0; count < 20; count++) made.push({ count: `${count}` });
		return function (at) {
			return this.from[0] + at.place[0] + made.length;
		};
	}
}
for (let at = 0; at < 3; at++)
	seen.push(new Reader(`reader ${at} `).charCodeAt({ place: [`place ${at} `] }));
console.log(seen.map(String).join("\n"));
