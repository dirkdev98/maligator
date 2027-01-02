import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";

const results = [];
function check(name, condition) {
	results.push([name, !!condition]);
}
function bytes(value) {
	return Array.from(value).join(",");
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

check("empty encode", encoder.encode("").length === 0);
check("empty decode", decoder.decode(new Uint8Array(0)) === "");
check(
	"lone surrogates use replacement",
	bytes(encoder.encode("\ud800\udc00\ud800X\udc00")) ===
		"240,144,128,128,239,191,189,88,239,191,189",
);
check(
	"malformed UTF-8 replacement boundaries",
	decoder.decode(new Uint8Array([0xe1, 0x80, 0x41])) === "\ufffdA" &&
		decoder.decode(new Uint8Array([0xed, 0xa0, 0x80])) === "\ufffd\ufffd\ufffd" &&
		decoder.decode(new Uint8Array([0xf0, 0x9f])) === "\ufffd",
);

/** Text below U+0100 whose units have one or two bytes in an order that doesn't repeat. */
function mixedLatin1(length, wide) {
	let text = "";
	for (let at = 0, state = length * 7 + wide; at < length; at++) {
		state = (state * 1103515245 + 12345) % 2147483648;
		text += String.fromCharCode(
			(state >> 16) % 8 < wide ? 128 + (state % 128) : state % 128,
		);
	}
	return text;
}
/** What `encodeInto` leaves in `size` bytes that were all 0xaa. */
function encodedInto(text, size) {
	const output = [];
	let read = 0;
	for (; read < text.length; read++) {
		const unit = text.charCodeAt(read);
		const encoded = unit < 128 ? [unit] : [0xc0 | (unit >> 6), 0x80 | (unit & 63)];
		if (output.length + encoded.length > size) break;
		output.push(...encoded);
	}
	const written = output.length;
	return [read, written, bytes(output.concat(Array(size - written).fill(0xaa)))].join();
}
let latin1Matches = true;
// The encoder takes 16 units at a time as long as there is room for all they could need.
for (const length of [1, 15, 16, 17, 18, 32, 33, 34, 49, 65])
	for (const wide of [0, 1, 4, 8]) {
		const text = mixedLatin1(length, wide);
		const needed = encoder.encode(text).length;
		for (const spare of [-17, -1, 0, 1, 2, 33]) {
			if (needed + spare < 0) continue;
			const target = new Uint8Array(needed + spare).fill(0xaa);
			const { read, written } = encoder.encodeInto(text, target);
			if ([read, written, bytes(target)].join() !== encodedInto(text, needed + spare))
				latin1Matches = false;
		}
	}
check("Latin-1 text around whole blocks, with and without room", latin1Matches);

const strictDecoder = new TextDecoder("utf-8", { fatal: true });
let malformedByteFound = true;
for (const length of [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 24, 31, 33, 63, 64, 65]) {
	const input = new Uint8Array(length).fill(97);
	const buffer = Buffer.from(input.buffer);
	malformedByteFound &&=
		decoder.decode(input) === "a".repeat(length) &&
		strictDecoder.decode(input) === "a".repeat(length);
	for (let at = 0; at < length; at++) {
		input[at] = 0xff;
		const expected = "a".repeat(at) + "\ufffd" + "a".repeat(length - at - 1);
		let rejected = false;
		try {
			strictDecoder.decode(input);
		} catch {
			rejected = true;
		}
		malformedByteFound &&=
			rejected && decoder.decode(input) === expected && buffer.toString() === expected;
		input[at] = 97;
	}
}
check("a malformed byte counts at every position of short text", malformedByteFound);

function concatBytes(parts) {
	const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		output.set(part, offset);
		offset += part.length;
	}
	return output;
}
const mixedSegments = [
	[encoder.encode("\u6771\u4eac\u0100\u20ac"), "\u6771\u4eac\u0100\u20ac"],
	[[0xe1, 0x80, 0x41], "\ufffdA"],
	[[0xed, 0xa0, 0x80], "\ufffd\ufffd\ufffd"],
	[[0xe0, 0x80], "\ufffd\ufffd"],
	[[0xc0, 0xaf], "\ufffd\ufffd"],
	[[0xf0, 0x9f, 0x98, 0x80], "\ud83d\ude00"],
	[[0xf0, 0x9f, 0x41], "\ufffdA"],
	[[0xf4, 0x90, 0x80, 0x80], "\ufffd\ufffd\ufffd\ufffd"],
	[[0xc3, 0xa9], "\u00e9"],
];
let shiftedRunsMatch = true;
for (let shift = 0; shift < 48; shift++) {
	const parts = [
		encoder.encode(shift % 2 === 0 ? "\u00e9" : "\u6771"),
		encoder.encode("a".repeat(shift)),
	];
	let expected = (shift % 2 === 0 ? "\u00e9" : "\u6771") + "a".repeat(shift);
	for (let round = 0; round < 8; round++) {
		for (const [segment, text] of mixedSegments.slice(round % 2 === 0 ? 1 : 0)) {
			parts.push(Uint8Array.from(segment), encoder.encode("b".repeat(round)));
			expected += text + "b".repeat(round);
		}
	}
	if (decoder.decode(concatBytes(parts)) !== expected) shiftedRunsMatch = false;
}
check(
	"decoding resumes across growth inside multi-byte and malformed runs",
	shiftedRunsMatch,
);

let latin1Expected = "\u00e9";
for (let shift = 0; shift < 40; shift++)
	latin1Expected += "x".repeat(shift) + "\u00ff\u00c0";
check(
	"Latin-1 runs survive growth",
	decoder.decode(encoder.encode(latin1Expected)) === latin1Expected,
);

for (const [label, raw, scalar] of [
	["Latin-1", [0xc3, 0xbf], "\u00ff"],
	["three-byte BMP", [0xed, 0x9f, 0xbf], "\ud7ff"],
	["astral", [0xf4, 0x8f, 0xbf, 0xbf], "\udbff\udfff"],
]) {
	const repeats = 33;
	const text = scalar.repeat(repeats);
	const expected = concatBytes(Array(repeats).fill(raw));
	check(label + " dense UTF-8 decodes exactly", decoder.decode(expected) === text);
	check(
		label + " dense UTF-8 encodes exactly",
		bytes(encoder.encode(text)) === bytes(expected),
	);

	const backing = Buffer.alloc(expected.length + 2, 0xa5);
	const window = backing.subarray(1, expected.length);
	const { read, written } = encoder.encodeInto(text, window);
	check(
		label + " bounded encoding stops before the last scalar and preserves adjacent bytes",
		read === text.length - scalar.length &&
			written === expected.length - raw.length &&
			bytes(window.subarray(0, written)) === bytes(expected.subarray(0, written)) &&
			backing[0] === 0xa5 &&
			backing.subarray(written + 1).every((byte) => byte === 0xa5),
	);
}

for (const [raw, scalar, invalid, replacement] of [
	[[0xc2, 0x80], "\u0080", [0xc2, 0x41], "�A"],
	[[0xe0, 0xa0, 0x80], "\u0800", [0xe0, 0x9f, 0x80], "���"],
	[[0xf0, 0x90, 0x80, 0x80], "\ud800\udc00", [0xf0, 0x8f, 0x80, 0x80], "����"],
]) {
	const count = 64;
	let preservesReplacement = true;
	for (const at of [0, 1, 15, 16, 17, 63]) {
		const input = Array(count).fill(raw);
		input[at] = invalid;
		const expected = scalar.repeat(at) + replacement + scalar.repeat(count - at - 1);
		if (decoder.decode(concatBytes(input)) !== expected) preservesReplacement = false;
	}
	check(
		"malformation in " + raw.length + "-byte run preserves maximal-subpart replacement",
		preservesReplacement,
	);
}

const withNul = "A\0B";
const nulBytes = encoder.encode(withNul);
check(
	"length-based codecs preserve embedded NUL",
	nulBytes.length === 3 && nulBytes[1] === 0 && decoder.decode(nulBytes) === withNul,
);
check(
	"C-string boundary rejects rather than truncates embedded NUL",
	existsSync(".") && !existsSync(".\0suffix"),
);

const large = "x".repeat(65536) + "\ud83d\ude00\ud800";
const encodedLarge = encoder.encode(large);
check(
	"large allocation length",
	encodedLarge.length === 65536 + 4 + 3 &&
		decoder.decode(encodedLarge).length === 65536 + 2 + 1,
);

const repeated = "😀a".repeat(65536);
const repeatedBytes = Buffer.from(repeated, "utf8");
check(
	"Buffer encodes each copy of a repeated leaf",
	repeatedBytes.length === 65536 * 5 && decoder.decode(repeatedBytes) === repeated,
);
const bounded = new Uint8Array(13).fill(0xa5);
const boundedResult = encoder.encodeInto(repeated, bounded);
check(
	"bounded encoding leaves the partial repetition untouched",
	boundedResult.read === 6 &&
		boundedResult.written === 10 &&
		bytes(bounded) === "240,159,152,128,97,240,159,152,128,97,165,165,165",
);
const crossing = "\udc00\ud800".repeat(65536);
const crossingOutput = new Uint8Array(8).fill(0xa5);
const crossingResult = encoder.encodeInto(crossing, crossingOutput);
check(
	"repeated leaves still pair surrogates across their boundary",
	crossingResult.read === 3 &&
		crossingResult.written === 7 &&
		bytes(crossingOutput) === "239,191,189,240,144,128,128,165",
);

let passed = 0;
for (const [name, condition] of results) {
	if (condition) passed++;
	else console.log(`FAIL: ${name}`);
}
console.log(`RESULT ${passed}/${results.length}`);
