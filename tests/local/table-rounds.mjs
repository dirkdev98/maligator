// Rounds of a cipher over tables that may be shorter than what the masks of their keys allow.
function encipher(words, at, keys, box) {
	let left = words[at];
	let right = words[at + 1];
	left ^= keys[0];
	let next = box[left >>> 24];
	next += box[0x100 | ((left >> 16) & 0xff)];
	next ^= box[0x200 | ((left >> 8) & 0xff)];
	next += box[0x300 | (left & 0xff)];
	right ^= next ^ keys[1];
	next = box[right >>> 24];
	next += box[0x100 | ((right >> 16) & 0xff)];
	next ^= box[0x200 | ((right >> 8) & 0xff)];
	next += box[0x300 | (right & 0xff)];
	left ^= next ^ keys[2];
	next = box[left >>> 24];
	next += box[0x100 | ((left >> 16) & 0xff)];
	next ^= box[0x200 | ((left >> 8) & 0xff)];
	next += box[0x300 | (left & 0xff)];
	right ^= next ^ keys[3];
	words[at] = right;
	words[at + 1] = left;
	return words;
}
function spread(from, to, word) {
	const mixed = (from[0] ^ from[1] ^ from[2] ^ from[3]) + (word ^ from[1]);
	to[0] = mixed ^ from[0];
	to[1] = mixed ^ from[1];
	to[2] = mixed ^ from[2];
	to[3] = mixed ^ from[3];
	to[4] = mixed >>> 1;
	to[5] = mixed | 1;
	to[6] = ~mixed;
	return to;
}
const table = (length, step) => {
	const items = new Int32Array(length);
	for (let index = 0; index < length; index++) items[index] = Math.imul(index + 1, step);
	return items;
};
const show = (value) =>
	Array.from(value, (item) =>
		typeof item === "bigint" ? `${item}n` : String(item),
	).join();
const attempt = (name, run) => {
	try {
		console.log(name, show(run()));
	} catch (error) {
		console.log(name, `${error.name}: ${error.message}`);
	}
};

const keys = table(18, 0x9e3779b1);
const box = table(1024, 0x85ebca6b);
for (let round = 0; round < 50; round++)
	attempt(round, () => encipher([round, round * 7919], 0, keys, box));
let conversions = 0;
const converting = {
	valueOf() {
		conversions++;
		return 77;
	},
};
const inputs = {
	words: () => new Int32Array([5, -6]),
	fractions: () => [1.5, "12"],
	short: () => [3],
	none: () => [],
	bigints: () => [1n, 2n],
	bigintAndNumber: () => [1, 2n],
	objects: () => [converting, converting],
	frozen: () => Object.freeze([1, 2]),
	symbols: () => [Symbol.iterator, 1],
};
const boxes = {
	whole: box,
	half: table(512, 3),
	most: table(0x310, 5),
	unsigned: new Uint32Array(box),
	bytes: new Uint8Array(1024).fill(9),
	doubles: new Float64Array(1024).fill(0.5),
	array: Array.from(box),
	empty: new Int32Array(0),
	object: { 7: 7 },
};
for (const [input, make] of Object.entries(inputs))
	for (const [name, given] of Object.entries(boxes))
		for (const at of [0, 1, "0", -1])
			attempt(`${input} ${name} ${at}`, () => encipher(make(), at, keys, given));
attempt("few keys", () => encipher([1, 2], 0, new Int32Array(2), box));
console.log(conversions);

const from = new Int32Array([1, -2, 3, 2147483647]);
for (let round = 0; round < 20; round++)
	attempt(round, () => spread(from, new Int32Array(7), round));
for (const [name, to] of Object.entries({
	short: () => new Int32Array(3),
	bytes: () => new Uint8Array(7),
	doubles: () => new Float64Array(7),
	none: () => new Uint32Array(0),
	array: () => [],
	frozen: () => Object.freeze([1]),
	itself: () => from,
}))
	for (const word of [1, 2.5, "3", undefined, 4n, converting])
		attempt(`${name} ${typeof word}`, () => spread(from, to(), word));
console.log(conversions);
