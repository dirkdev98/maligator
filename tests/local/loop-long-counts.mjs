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

for (let round = 0; round < 3; round++) {
	console.log(total(filled(LENGTH), 0.5), total(numbered(LENGTH), round));
	console.log(JSON.stringify(around()), latest(LENGTH));
}
