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
console.log(seen.map(String).join("\n"));
