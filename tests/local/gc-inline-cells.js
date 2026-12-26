// Compiled code takes the cells of literals, functions and captured variables itself. It has
// to write all of such a cell, since the cell still holds what died in it.
const KEEP = 64;
const kept = [];

function make(round) {
	let count = round;
	const pair = { first: round, second: [round, round + 1, round + 2] };
	const spare = [round];
	const next = () => (count += pair.first);
	return { pair, spare, next };
}

const ROUNDS = 4_000;
let passed = 0;
for (let round = 0; round < ROUNDS; round++) {
	const { pair, spare, next } = make(round);
	const slot = round % KEEP;
	const old = kept[slot];
	if (old !== undefined) {
		const from = round - KEEP;
		const isSame =
			old.pair.first === from &&
			old.pair.second.join() === `${from},${from + 1},${from + 2}` &&
			old.spare.push("more") === 2 &&
			old.spare[0] === from &&
			old.next() === 2 * from &&
			old.next() === 3 * from;
		if (isSame) passed++;
	}
	kept[slot] = { pair, spare, next };
}

const checked = ROUNDS - KEEP;
console.log(`gc-inline-cells PASS ${passed}/${checked}`);
