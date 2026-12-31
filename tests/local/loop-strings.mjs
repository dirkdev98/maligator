// Loops that read a string by `charCodeAt`, over every way a string can be kept and over
// what is no string at all.

const plain = "The quick brown fox jumps over the lazy dog, twice: ";
const long = plain.repeat(12);
const wide = "caf\u00e9 \u20ac 12 \ud83d\ude00 na\u00efve ";

function appended(from, count) {
	let text = from;
	for (let turn = 0; turn < count; turn++) text += String.fromCharCode(97 + (turn % 26));
	return text;
}

const keeps = () => ({
	empty: "",
	unit: "x",
	short: plain.slice(4, 9),
	inCell: plain,
	owned: long,
	slice: long.slice(37, 511),
	sliceOfSlice: long.slice(37, 511).slice(13, 300),
	rope: `${long}${long.slice(3)}`,
	ropeOfRopes: [1, 2, 3].reduce((text, digit) => text + long.slice(digit) + digit, "!"),
	builder: appended("", 400),
	builderPrefix: appended(appended("seed", 300).slice(0, 250), 9),
	latin: "caf\u00e9 na\u00efve \u00ff\u0000",
	wide,
	wideLong: wide.repeat(40),
	wideSlice: wide.repeat(40).slice(5, 400),
	latinSliceOfWide: (wide + long).slice(wide.length, wide.length + 90),
});

function hash(text) {
	let sum = 7;
	for (let at = 0; at < text.length; at++) sum = (sum * 31 + text.charCodeAt(at)) | 0;
	return sum;
}

function hashWithLimit(text, limit) {
	let sum = 7;
	for (let at = 0; at < limit; at++) sum = (sum * 33) ^ text.charCodeAt(at);
	return sum;
}

function total(text, from, step, turns) {
	let sum = 0;
	let at = from;
	for (let turn = 0; turn < turns; turn++) {
		sum += text.charCodeAt(at);
		at += step;
	}
	return sum;
}

function spaces(text) {
	let count = 0;
	for (let at = text.length - 1; at >= 0; at--) if (text.charCodeAt(at) === 32) count++;
	return count;
}

function skip(text, from) {
	let at = from;
	while (text.charCodeAt(at) !== 44) {
		if (at > text.length) return -1;
		at++;
	}
	return at;
}

function shared(left, right) {
	let at = 0;
	while (at < left.length && left.charCodeAt(at) === right.charCodeAt(at)) at++;
	return at;
}

function last(text) {
	let unit;
	for (let at = 0; at < text.length; at++) unit = text.charCodeAt(at);
	return unit;
}

function encode(text, bytes) {
	let size = 0;
	for (let at = 0; at < text.length; at++) {
		const unit = text.charCodeAt(at);
		if (unit < 0x80) bytes[size++] = unit;
		else if (unit < 0x800) {
			bytes[size++] = 0xc0 | (unit >> 6);
			bytes[size++] = 0x80 | (unit & 0x3f);
		} else {
			bytes[size++] = 0xe0 | (unit >> 12);
			bytes[size++] = 0x80 | ((unit >> 6) & 0x3f);
			bytes[size++] = 0x80 | (unit & 0x3f);
		}
	}
	return size;
}

const bytes = new Uint8Array(4000);
for (let round = 0; round < 3; round++)
	for (const [name, text] of Object.entries(keeps())) {
		const size = encode(text, bytes);
		console.log(
			name,
			text.length,
			hash(text),
			hashWithLimit(text, 40),
			total(text, 0, 1, 20),
			spaces(text),
			skip(text, 0),
			shared(text, long),
			shared(long, text),
			last(text),
			size,
			bytes.subarray(0, size).reduce((sum, byte) => (sum * 3 + byte) % 9973, 0),
		);
	}

// Keys that name no unit, or only once they are converted.
for (const [from, step, turns] of [
	[-3, 1, 9],
	[0, 0.5, 9],
	[-0, 1, 3],
	[45, 3, 9],
	[NaN, 1, 2],
	[2 ** 31 - 2, 1, 4],
	[2 ** 32, 1, 4],
	["1", 1, 3],
	[undefined, 1, 2],
	[null, 1, 4],
	[true, 1, 4],
])
	console.log(String(from), step, total(plain, from, step, turns));

// The text of the string that a loop reads, taken in ways that may keep it differently after.
function whileTaken(text, take) {
	let sum = 0;
	for (let at = 0; at < text.length; at++) {
		sum = (sum * 31 + text.charCodeAt(at)) | 0;
		if (at % 7 === 3) sum ^= take(text, at);
	}
	return sum;
}
function whileAppending(text) {
	let more = text;
	for (let at = 0; at < text.length; at++)
		more += String.fromCharCode(text.charCodeAt(at) ^ 1);
	return hash(more);
}
function whileJoining(text) {
	let made = "";
	for (let at = 0; at < text.length; at++)
		made = `${text.charCodeAt(at)}${made}`.slice(0, 90);
	return made;
}
function whileOrdered(text, others) {
	let smaller = 0;
	for (let at = 0; at < others.length; at++)
		if (text < others[at]) smaller += text.charCodeAt(at);
	return smaller;
}
function whileSame(text, others) {
	let same = 0;
	for (let at = 0; at < others.length; at++) {
		if (text === others[at]) same += text.charCodeAt(at);
		else if (others[at] !== undefined) same -= text.charCodeAt(at + 1);
	}
	return same;
}
function whileNumbered(text) {
	let sum = 0;
	for (let at = 0; at < text.length; at++) sum += +text + text.charCodeAt(at);
	return sum;
}
const takes = {
	normalize: (text) => text.normalize("NFD").length,
	compare: (text, at) => text.localeCompare(long.slice(at)),
	upper: (text) => text.toUpperCase().charCodeAt(2),
	index: (text) => text.indexOf("\u20ac"),
	number: (text) => Number.parseInt(text, 36) | 0,
	match: (text) => text.search(/\p{Lu}/u),
	encode: (text) => encodeURIComponent(text.slice(0, 5)).length,
};
for (const [name, take] of Object.entries(takes)) {
	const { short, inCell, owned, slice, builder, latin } = keeps();
	for (const text of [short, inCell, owned, slice, builder, latin])
		console.log(name, whileTaken(text, take), hash(text));
}
for (const text of [plain, long, appended("ab", 60), "\u00ff\u00fe", "77"])
	console.log(whileAppending(text), whileJoining(text), whileNumbered(text));
for (const compare of [whileOrdered, whileSame])
	for (const text of [plain, long.slice(0, plain.length), appended("", 60)])
		console.log(
			compare(text, [
				long,
				plain,
				`${text.slice(0, 9)}${text.slice(9)}`,
				"U",
				`${text}`,
				7,
			]),
		);

// What has a `charCodeAt` of its own, and what has none.
class Units {
	constructor(length) {
		this.length = length;
		this.calls = [];
	}
	charCodeAt(at) {
		this.calls.push(at);
		return at === 3 ? "4" : at * 2;
	}
}
const units = new Units(6);
console.log(hash(units), last(units), units.calls.join());
console.log(hash(new String(plain)), last(new String("ab")));
console.log(hash(Object.assign([1, 2, 3], { charCodeAt: (at) => at + 40 })));
console.log(hash([]), hash({ length: 0 }));
for (const none of [[1, 2], { length: 2 }, 12, null, undefined])
	try {
		console.log(hash(none));
	} catch (error) {
		console.log(error.constructor.name);
	}
console.log(hash(plain), hash(long));

function fromInside(texts) {
	const out = [];
	for (const text of texts)
		try {
			let sum = 0;
			for (let at = 0; at < text.length; at++) {
				sum += text.charCodeAt(at);
				if (sum > 4000) throw new RangeError(`${at} ${sum}`);
			}
			out.push(sum);
		} catch (error) {
			out.push(error.message);
		}
	return out;
}
console.log(fromInside([plain, "abc", long, new Units(2), 5, wide]).join());

// Strings, tables and limits that the function captured or was called on.
function distances(words) {
	const row = [];
	const other = [];
	const measure = (left, right) => {
		if (left.length === 0) return right.length;
		let next = 0;
		for (let at = 0; at < right.length; at++) {
			row[at] = at;
			other[at] = right.charCodeAt(at);
		}
		row[right.length] = right.length;
		for (let i = 0; i < left.length; i++) {
			next = i + 1;
			for (let j = 0; j < right.length; j++) {
				const here = next;
				next = row[j] + (left.charCodeAt(i) === other[j] ? 0 : 1);
				if (next > here + 1) next = here + 1;
				if (next > row[j + 1] + 1) next = row[j + 1] + 1;
				row[j] = here;
			}
			row[right.length] = next;
		}
		return next;
	};
	return words.map((left) => words.map((right) => measure(left, right)).join(" "));
}
console.log(
	distances(["kitten", "sitting", "", "caf\u00e9", "\u20ac\u20ac", "sit", plain]).join(
		"\n",
	),
);

function reader(text, table, shift) {
	return (from, to) => {
		let sum = 0;
		for (let at = from; at < to; at++) sum += table[text.charCodeAt(at) & 15] << shift;
		return sum;
	};
}
const table = Array.from({ length: 16 }, (_, at) => at * at);
for (const text of [plain, long.slice(9), wide, new Units(60)]) {
	const read = reader(text, table, 2);
	console.log(read(0, 40), read(30, 60), read(-1, 3), read(0.5, 3), read("2", "4"));
}
console.log(reader(plain, new Uint8Array(16).fill(3), 0)(0, 40));

// A variable that something else stores to may hold another string on every turn.
function swapping(text, table) {
	return {
		sum(from, to) {
			let sum = 0;
			for (let at = from; at < to; at++) sum += table[text.charCodeAt(at) & 15];
			return sum;
		},
		swap(next, other) {
			text = next;
			table = other;
		},
	};
}
const swapped = swapping(plain, table);
console.log(swapped.sum(0, 40), swapped.sum(30, 60));
swapped.swap(wide, new Uint8Array(16).fill(3));
console.log(swapped.sum(0, 12), swapped.sum(0, 30));

function onThis() {
	"use strict";
	let sum = 0;
	for (let at = 0; at < this.length; at++) sum += this.charCodeAt(at);
	return sum;
}
console.log(onThis.call(plain), onThis.call(new Units(3)), onThis.call(wide));

// The inner loop compares one unit of the outer string with all of a list.
function countSame(text, list, from, to) {
	let same = 0;
	for (let i = from; i < to; i++) {
		for (let j = 0; j < list.length; j++) {
			if (text.charCodeAt(i) === list[j]) same++;
			if (list[j] > text.charCodeAt(i)) same += 0.5;
		}
	}
	return same;
}
function countWithin(text, list) {
	let same = 0;
	for (let i = 0; i < text.length; i++) {
		for (let j = 0; j < list.length; j++) {
			try {
				if (text.charCodeAt(i) === list[j]) same++;
				else same += list[j];
			} catch (error) {
				same += error.name.length;
			}
		}
	}
	return same;
}
const unitsOf = (text) => Array.from(text, (_, index) => text.charCodeAt(index));
let asked = 0;
const asking = {
	valueOf() {
		asked++;
		return 98;
	},
};
for (const text of ["abcabc", "\u0100b\uffff", "", new String("abc")])
	for (const list of [
		unitsOf("abcxyz"),
		[97, "98", 99.5, NaN, undefined, null],
		[97, asking, 98n, 97],
		[],
	]) {
		console.log(
			countSame(text, list, 0, text.length),
			countSame(text, list, 2, 9),
			asked,
		);
		console.log(countSame(text, list, -2, 2));
	}
for (const text of ["abcabc", "\u0100b\uffff"])
	for (const list of [unitsOf("abz"), [1, "2", asking], [Symbol.iterator, 97], [1n]])
		console.log(countWithin(text, list), asked);
