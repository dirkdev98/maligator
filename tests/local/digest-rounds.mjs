// Rounds of digests over typed arrays, checked against `node:crypto`, and sums in which one
// operand is wider than an int32 while the operation before it made the other.
import { createHash } from "node:crypto";

const rotate = (x, by) => (x << by) | (x >>> (32 - by));

/** The padded message as words. */
const pad = (bytes, bigEndian) => {
	const length = ((bytes.length + 8) >> 6) * 64 + 64;
	const padded = new Uint8Array(length);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(length - (bigEndian ? 4 : 8), bytes.length * 8, !bigEndian);
	const words = new Int32Array(length / 4);
	for (let index = 0; index < words.length; index++)
		words[index] = view.getInt32(index * 4, !bigEndian);
	return words;
};
const hex = (words, bigEndian) => {
	const view = new DataView(new ArrayBuffer(words.length * 4));
	words.forEach((word, index) => view.setInt32(index * 4, word, !bigEndian));
	return Buffer.from(view.buffer).toString("hex");
};

const sha1 = (bytes) => {
	const words = pad(bytes, true);
	const w = new Int32Array(80);
	const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0];
	for (let block = 0; block < words.length; block += 16) {
		for (let i = 0; i < 16; i++) w[i] = words[block + i];
		for (let i = 16; i < 80; i++)
			w[i] = rotate(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
		let [a, b, c, d, e] = h;
		for (let i = 0; i < 80; i++) {
			let f = 0;
			if (i < 20) f = ((b & c) | (~b & d)) + 0x5a827999;
			else if (i < 40) f = (b ^ c ^ d) + 0x6ed9eba1;
			else if (i < 60) f = ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc;
			else f = (b ^ c ^ d) + 0xca62c1d6;
			const next = (rotate(a, 5) + f + e + w[i]) | 0;
			e = d;
			d = c;
			c = rotate(b, 30);
			b = a;
			a = next;
		}
		[a, b, c, d, e].forEach((value, index) => (h[index] = (h[index] + value) | 0));
	}
	return hex(h, true);
};

/** The first 32 bits of the fraction of a root of each of the first primes. */
const fractions = (count, power) => {
	const out = [];
	for (let n = 2; out.length < count; n++) {
		let isPrime = true;
		for (let by = 2; by * by <= n; by++) if (n % by === 0) isPrime = false;
		if (isPrime) out.push(((n ** power % 1) * 2 ** 32) | 0);
	}
	return out;
};
const K256 = new Int32Array(fractions(64, 1 / 3));
const sha256 = (bytes) => {
	const words = pad(bytes, true);
	const w = new Int32Array(64);
	const h = fractions(8, 1 / 2);
	for (let block = 0; block < words.length; block += 16) {
		for (let i = 0; i < 16; i++) w[i] = words[block + i];
		for (let i = 16; i < 64; i++) {
			const x = w[i - 15];
			const y = w[i - 2];
			const s0 = rotate(x, 25) ^ rotate(x, 14) ^ (x >>> 3);
			const s1 = rotate(y, 15) ^ rotate(y, 13) ^ (y >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
		}
		let [a, b, c, d, e, f, g, k] = h;
		for (let i = 0; i < 64; i++) {
			const s1 = rotate(e, 26) ^ rotate(e, 21) ^ rotate(e, 7);
			const t1 = (k + s1 + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
			const s0 = rotate(a, 30) ^ rotate(a, 19) ^ rotate(a, 10);
			const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
			k = g;
			g = f;
			f = e;
			e = (d + t1) | 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		[a, b, c, d, e, f, g, k].forEach(
			(value, index) => (h[index] = (h[index] + value) | 0),
		);
	}
	return hex(h, true);
};

const MD5_SHIFTS = [
	[7, 12, 17, 22],
	[5, 9, 14, 20],
	[4, 11, 16, 23],
	[6, 10, 15, 21],
];
const T5 = new Uint32Array(64).map((_, i) =>
	Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32),
);
const md5 = (bytes) => {
	const words = pad(bytes, false);
	const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
	for (let block = 0; block < words.length; block += 16) {
		let [a, b, c, d] = h;
		for (let i = 0; i < 64; i++) {
			let f = 0;
			let at = i;
			if (i < 16) f = (b & c) | (~b & d);
			else if (i < 32) {
				f = (d & b) | (~d & c);
				at = 5 * i + 1;
			} else if (i < 48) {
				f = b ^ c ^ d;
				at = 3 * i + 5;
			} else {
				f = c ^ (b | ~d);
				at = 7 * i;
			}
			const sum = (f + a + T5[i] + words[block + (at & 15)]) | 0;
			a = d;
			d = c;
			c = b;
			b = (b + rotate(sum, MD5_SHIFTS[i >> 4][i & 3])) | 0;
		}
		[a, b, c, d].forEach((value, index) => (h[index] = (h[index] + value) | 0));
	}
	return hex(h, false);
};

for (const length of [0, 1, 3, 55, 56, 64, 119, 1000]) {
	const bytes = Buffer.from({ length }, (_, index) => (index * 37 + length) & 255);
	for (const [name, digest] of Object.entries({ sha1, sha256, md5 }))
		console.log(
			name,
			length,
			digest(bytes) === createHash(name).update(bytes).digest("hex"),
		);
}

const wideOnTheRight = (t, n, seed) => {
	const b = seed ^ 0x5a;
	let c = 0;
	for (let i = 0; i < n; i++) c = (c ^ ((b & 3) + 0xb193700b + t[i])) | 0;
	return c;
};
const wideAfterChange = (t, n, seed) => {
	let b = seed ^ 0x5a;
	let c = ~seed;
	for (let i = 0; i < n; i++) {
		c = ((b & 3) + 0xb193700b + t[i]) | 0;
		b = ((c ^ b) + 0xe9b5dba5) | 0;
	}
	return b ^ c;
};
const wideOnTheLeft = (t, n, seed) => {
	const b = seed ^ 0x5a;
	let c = 0;
	for (let i = 0; i < n; i++) c = (c ^ (0xb193700b + (b & 3) + t[i])) | 0;
	return c;
};
const takenFromIt = (t, n, seed) => {
	const b = seed ^ 0x5a;
	let c = 0;
	for (let i = 0; i < n; i++) c = (c ^ (0xb193700b - (b & 3) - t[i])) | 0;
	return c;
};
const unsignedOnTheRight = (t, n, seed) => {
	const b = seed ^ 0x5a;
	const wide = ~seed >>> 0;
	let c = 0;
	for (let i = 0; i < n; i++) c = (c + ((t[i] ^ b) + wide)) | 0;
	return c;
};
const unsignedOnTheLeft = (t, n, seed) => {
	const b = seed ^ 0x5a;
	const wide = ~seed >>> 0;
	let c = 0;
	for (let i = 0; i < n; i++) c = (c + (wide + (t[i] ^ b))) | 0;
	return c;
};
const remainderOfSum = (t, n, seed) => {
	let c = 0;
	for (let i = 0; i < n; i++)
		c = (c * 31 + ((((t[i] ^ seed) & 63) + 2147483600) % 256)) | 0;
	return c;
};
const bucketOf = (x) => ((x >>> 31) + 0x7fffffff) % 1000;
const bucketsOnce = (t, n, seed) =>
	`${bucketOf(t[0] ^ seed)} ${bucketOf(t[n - 1] ^ ~seed)}`;
/** Has more values than there are registers, so that some wait in the frame. */
const crowded = (t, n, s) => {
	let [a, b, c, d] = [s | 0, s ^ 0x5a, ~s, (s * 7) | 0];
	let [e, f, g, h] = [s >>> 0, (s ^ 9) >>> 0, ~s >>> 0, (s * 5) >>> 0];
	let [j, k, l, m] = [s + 1, s + 2, s + 3, s + 4].map((value) => value >>> 0);
	for (let i = 0; i < n; i++) {
		a = ((b & 3) + e + t[i]) | 0;
		b = ((c ^ a) + f + 0x9e3779b9) | 0;
		c = (g + (d & b) + t[i]) | 0;
		d = ((a | c) + h - t[i]) | 0;
		e = ((d ^ b) + j) >>> 0;
		f = (k - (a & 7)) >>> 0;
		g = ((b ^ 5) + l) >>> 0;
		h = (m + (c ^ 6)) >>> 0;
		j = (j + e) >>> 0;
		k = (k ^ f) >>> 0;
		l = (l + g) >>> 0;
		m = (m ^ h) >>> 0;
	}
	return [a, b, c, d, e, f, g, h, j, k, l, m];
};
const signed = new Int32Array(64).map((_, i) => Math.imul(i + 3, 0x9e3779b1) ^ (i << 7));
const unsigned = new Uint32Array(signed);
for (const table of [signed, unsigned])
	for (const [name, sum] of Object.entries({
		wideOnTheRight,
		wideAfterChange,
		wideOnTheLeft,
		takenFromIt,
		unsignedOnTheRight,
		unsignedOnTheLeft,
		remainderOfSum,
		bucketsOnce,
		crowded,
	}))
		for (const seed of [0, 77, -5, 0x7fffffff, -0x80000000])
			console.log(name, seed, String(sum(table, 1, seed)), String(sum(table, 64, seed)));
