// Loops with many turns that make no garbage themselves, over what nothing else holds. A
// collection that waits for them comes between two turns.
const LENGTH = 200_000;

const words = (length) => Array.from({ length: length / 1000 }, (_, at) => `w${at}`);

function total(values, scale) {
	let sum = 0;
	for (let index = 0; index < values.length; index++) sum += values[index] * scale;
	return sum;
}
function filled(length) {
	const values = new Float64Array(length);
	for (let index = 0; index < length; index++) values[index] = index / 2;
	return values;
}
function numbered(length) {
	const values = Array(length).fill(1);
	for (let index = 0; index < values.length; index++) values[index] = index & 255;
	return values;
}
/** Has more values from before the loop than there are registers. */
function around() {
	const [a, b, c, d] = words(8000);
	const [e, f, g, h] = [{ a }, { b }, { c }, { d }];
	const [i, j, k, l] = [[e], [f], [g], [h]];
	const [m, n] = [LENGTH / 3, LENGTH / 7];
	let sum = 0;
	let ratio = 1;
	for (let index = 0; index < LENGTH; index++) {
		sum = (sum + index) | 0;
		ratio = (ratio + m) / n;
	}
	return [a + b + c + d, e.a + f.b + g.c + h.d, i.concat(j, k, l), sum, ratio];
}
/** Changes which object it holds in the loop. */
function latest(length) {
	const rows = words(length).map((word) => ({ word }));
	let held = rows[0];
	for (let index = 0; index < length; index++)
		if (index % 1000 === 0) held = rows[index / 1000];
	return held.word;
}
/** Moves more values around than there are registers, and reads past the end of `table` at `past`. */
function mixed(past) {
	const table = new Int32Array(16);
	for (let at = 0; at < 16; at++) table[at] = at * 0x9e3779b1;
	let [a, b, c, d] = [past | 0, past ^ 1, past ^ 2, past ^ 3];
	let [e, f, g, h] = [past ^ 4, past ^ 5, past ^ 6, past ^ 7];
	let [i, j, k, l] = [past ^ 8, past ^ 9, past ^ 10, past ^ 11];
	let [m, n, o, p] = [past ^ 12, past ^ 13, past ^ 14, past ^ 15];
	let first = { past };
	let held = { past: [past] };
	for (let index = 0; index < LENGTH; index++) {
		const at = index === past ? index : index & 15;
		const sum = (((a << 5) | (a >>> 27)) + (e ^ (i & m)) + p + table[at]) | 0;
		const other = (((c << 9) | (c >>> 23)) ^ (g + k) ^ o) | 0;
		table[(index * 7) & 15] = sum;
		p = o;
		o = n;
		n = (m + other) | 0;
		m = l;
		l = k;
		k = j;
		j = i ^ sum;
		i = h;
		h = g;
		g = (f + other) | 0;
		f = e;
		e = d;
		d = c ^ other;
		c = b;
		b = a;
		a = sum;
		const last = first;
		first = held;
		held = last;
	}
	const words = [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, ...table];
	return JSON.stringify([words, first, held]);
}

for (let round = 0; round < 3; round++) {
	console.log(total(filled(LENGTH), 0.5), total(numbered(LENGTH), round));
	console.log(JSON.stringify(around()), latest(LENGTH));
	console.log(mixed(-1), mixed(150_001));
}
