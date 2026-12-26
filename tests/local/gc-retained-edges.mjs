// Values whose only path from a root runs through a string, a symbol key or a shape,
// built and checked across the collections that a small nursery forces.
const ROUNDS = 40;
const WIDTH = 400;
const kept = [];
let failures = 0;

function check(actual, expected, what) {
	if (actual === expected) return;
	if (failures++ < 5) console.log(`${what}: ${actual} is not ${expected}`);
}

// Long enough that a slice shares it instead of copying.
function longText(seed) {
	return `text ${seed} `.repeat(40);
}

function garbage() {
	let last;
	for (let i = 0; i < 3000; i++)
		last = { index: i, text: `garbage ${i}`, list: [i, last && i] };
	return last;
}

function keysOf(object) {
	const keys = [];
	for (const key in object) keys.push(key);
	return keys.join();
}

for (let round = 0; round < ROUNDS; round++) {
	for (let i = 0; i < WIDTH; i++) {
		const seed = `${round}-${i}`;
		const base = `a flat string long enough to slice ${seed}`;
		kept.push({
			seed,
			flat: base,
			slice: longText(seed).slice(2),
			rope: [`left half of the rope ${seed}, `, `right half of the rope ${seed}`].reduce(
				(a, b) => a + b,
			),
			big: 2n ** 70n + BigInt(round * WIDTH + i),
		});
	}
	// These objects die at once, so only their shapes still hold the key list and the symbol.
	const make = () => ({ [`first${round}`]: 1, [`second${round}`]: 3 });
	keysOf(make());
	keysOf({ [`first${round}`]: 1, [Symbol(`symbol ${round}`)]: 2 });
	kept.push({ make, keys: `first${round},second${round}`, round });
	garbage();
}

let index = 0;
for (let round = 0; round < ROUNDS; round++) {
	for (let i = 0; i < WIDTH; i++) {
		const { seed, flat, slice, rope, big } = kept[index++];
		check(seed, `${round}-${i}`, "seed");
		check(flat, `a flat string long enough to slice ${seed}`, "flat");
		check(slice, longText(seed).slice(2), "slice");
		check(rope, `left half of the rope ${seed}, right half of the rope ${seed}`, "rope");
		check(big - 2n ** 70n, BigInt(round * WIDTH + i), "bigint");
	}
	const { make, keys } = kept[index++];
	check(keysOf(make()), keys, "keys");
}
console.log(failures === 0 ? "retained" : `${failures} failures`);
