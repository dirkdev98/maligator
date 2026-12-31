// A round over typed arrays as hashes write it: many reads and writes of a few arrays, more
// operations than a fast version of a loop usually may add.
const TABLE = new Uint32Array([
	0x428a2f98, 0xd728ae22, 0x71374491, 0x23ef65cd, 0xb5c0fbcf, 0xec4d3b2f, 0xe9b5dba5,
	0x8189dbbc, 0x3956c25b, 0xf348b538, 0x59f111f1, 0xb605d019, 0x923f82a4, 0xaf194f9b,
	0xab1c5ed5, 0xda6d8118,
]);

const rounds = (state, high, low, table, count) => {
	let ah = state[0] | 0;
	let al = state[1] | 0;
	let bh = state[2] | 0;
	let bl = state[3] | 0;
	let ch = state[4] | 0;
	let cl = state[5] | 0;
	let dh = state[6] | 0;
	let dl = state[7] | 0;
	for (let i = 0; i < count; i++) {
		const j = i & 15;
		if (i > 15) {
			const h = high[(i + 1) & 15];
			const l = low[(i + 1) & 15];
			const sh = ((h >>> 1) | (l << 31)) ^ ((h >>> 8) | (l << 24)) ^ (h >>> 7);
			const sl =
				((l >>> 1) | (h << 31)) ^ ((l >>> 8) | (h << 24)) ^ ((l >>> 7) | (h << 25));
			const sum = low[j] + low[(i + 9) & 15] + (sl >>> 0);
			high[j] = high[j] + high[(i + 9) & 15] + sh + ((sum / 0x100000000) | 0);
			low[j] = sum;
		}
		const eh =
			((ah >>> 14) | (al << 18)) ^ ((ah >>> 18) | (al << 14)) ^ ((al >>> 9) | (ah << 23));
		const el =
			((al >>> 14) | (ah << 18)) ^ ((al >>> 18) | (ah << 14)) ^ ((ah >>> 9) | (al << 23));
		const mh = (bh & ch) ^ (~bh & dh);
		const ml = (bl & cl) ^ (~bl & dl);
		const tl = (dl >>> 0) + (el >>> 0) + (ml >>> 0) + table[(i * 2 + 1) & 15] + low[j];
		const th = dh + eh + mh + table[(i * 2) & 15] + high[j] + ((tl / 0x100000000) | 0);
		dh = ch | 0;
		dl = cl | 0;
		ch = bh | 0;
		cl = bl | 0;
		bh = ah | 0;
		bl = al | 0;
		ah = (th - eh) | 0;
		al = (tl - ml) | 0;
	}
	return [ah, al, bh, bl, ch, cl, dh, dl].join();
};

const start = [
	0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b, 0x3c6ef372, 0xfe94f82b, 1, -1,
];
const words = (seed, length = 16) =>
	Uint32Array.from({ length }, (_, i) => Math.imul(seed + i, 0x9e3779b1));
const show = (high, low) => `${Array.from(high).join()} ${Array.from(low).join()}`;
const attempt = (name, high, low, table, count) => {
	let result;
	try {
		result = rounds(start, high, low, table, count);
	} catch (error) {
		result = `${error.constructor.name}: ${error.message}`;
	}
	console.log(name, result, show(high, low));
};

for (let i = 0; i < 40; i++) rounds(start, words(i), words(i * 3), TABLE, 80);
attempt("words", words(7), words(11), TABLE, 80);
attempt("no turns", words(7), words(11), TABLE, 0);

const reads = [];
const noted = new Proxy(Array.from(words(3)), {
	get(target, key, receiver) {
		if (typeof key === "string" && /^\d+$/.test(key)) reads.push(key);
		return Reflect.get(target, key, receiver);
	},
});
const memory = new ArrayBuffer(64, { maxByteLength: 64 });
const resizable = new Uint32Array(memory);
resizable.set(words(9));
let turns = 0;
const shrinking = Object.defineProperty(Array.from(TABLE), "3", {
	get() {
		if (++turns === 2) memory.resize(16);
		return 3;
	},
});

// Taken by name from here, these say nothing about what the parameters of `rounds` hold, so
// the loop still expects typed arrays of one kind.
const others = {
	signed: () => [Int32Array.from(words(7)), Int32Array.from(words(11)), TABLE],
	doubles: () => [
		Float64Array.from(words(7)),
		Float64Array.from(words(11), (n) => n / 3),
		TABLE,
	],
	bytes: () => [Uint8Array.from(words(7)), Uint8ClampedArray.from(words(11)), TABLE],
	"plain arrays": () => [Array.from(words(7)), Array.from(words(11)), TABLE],
	"one array twice": () => [...new Array(2).fill(words(5)), TABLE],
	"a short table": () => [words(7), words(11), TABLE.subarray(0, 9)],
	"short words": () => [words(7, 12), words(11, 5), TABLE],
	bigints: () => [
		BigUint64Array.from({ length: 16 }, (_, i) => BigInt(i)),
		words(11),
		TABLE,
	],
	"a table that notes its reads": () => [words(7), words(11), noted],
	"an array that shrinks under the loop": () => [resizable, words(11), shrinking],
	"no arrays": () => ["0123456789abcdef", { length: 0 }, 5],
};
for (const name of Object.keys(others)) attempt(name, ...others[name](), 40);
console.log(reads.join());
