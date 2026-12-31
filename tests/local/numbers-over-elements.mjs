// Loops that store a number where they just read one, over arrays that also have other values,
// while the collector marks and moves on in between.
const keep = [];
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
};

function bump(list, rounds) {
	for (let round = 0; round < rounds; round++)
		for (let index = 0; index < list.length; index++) {
			const before = list[index];
			list[index] = before + 1;
		}
	return list;
}

function distance(left, right) {
	const row = [];
	for (let index = 0; index <= right.length; index++) row[index] = index;
	for (let at = 1; at <= left.length; at++) {
		let corner = at - 1;
		let before = at;
		for (let index = 0; index < right.length; index++) {
			const above = row[index + 1];
			const cost = left.charCodeAt(at - 1) === right.charCodeAt(index) ? 0 : 1;
			const next = Math.min(above + 1, before + 1, corner + cost);
			corner = above;
			row[index] = before;
			before = next;
		}
		row[right.length] = before;
	}
	return row[right.length];
}

/** The store comes after one that can put an object where the number was. */
function replace(list, other, value) {
	let sum = 0;
	for (let index = 0; index < list.length; index++) {
		const before = list[index];
		other[index] = value;
		list[index] = before * 2;
		sum += typeof list[index] === "number" ? 1 : 0;
	}
	return sum;
}

const shapes = {
	integers: () => Array.from({ length: 40 }, (_, index) => index),
	fractions: () => Array.from({ length: 40 }, (_, index) => index / 3),
	extremes: () => [2147483647, -2147483648, -0, NaN, Infinity, 2 ** 53],
	objects: () => Array.from({ length: 10 }, (_, index) => ({ valueOf: () => index })),
	strings: () => ["a", "b", 3, "c"],
	mixed: () => [1, "x", 2.5, null, undefined, true, 4],
	holes: () => [1, , 3, , 5],
	frozen: () => Object.freeze([1, 2, 3]),
	bigints: () => [1, 2, 3n],
};
const text = (value) =>
	JSON.stringify(value, (_, entry) =>
		typeof entry === "number" && !Number.isFinite(entry)
			? String(entry)
			: Object.is(entry, -0)
				? "-0"
				: entry === undefined
					? "undefined"
					: typeof entry === "bigint"
						? `${entry}n`
						: entry,
	);
for (const [name, make] of Object.entries(shapes)) {
	for (const rounds of [1, 3])
		console.log(name, rounds, text(attempt(() => bump(make(), rounds))));
	const list = make();
	console.log(
		name,
		attempt(() => replace(list, list, { kept: name })),
		text(attempt(() => list)),
	);
	console.log(
		name,
		attempt(() => replace(make(), [], { kept: name })),
	);
}

/** Puts an object over the number that it read, in a loop between the read and its own store. */
function passThrough(list, at, value, rounds) {
	const was = list[at];
	for (let round = 0; ; round++) {
		if (round >= rounds) break;
		list[at] = value;
	}
	list[at] = was + 1;
	return list[at];
}

let passed = 0;
const counters = [1, 2, 3, 4];
for (let turn = 0; turn < 20000; turn++)
	passed += passThrough(counters, turn & 3, { turn }, turn % 3);
console.log(passed, counters.join());

let total = 0;
for (let turn = 0; turn < 300; turn++) {
	const list = Array.from({ length: 200 }, (_, index) =>
		index % 7 === 0 ? { index } : index,
	);
	keep[turn % 50] = list;
	const numbers = list.map((entry) => (typeof entry === "number" ? entry : entry.index));
	bump(numbers, 3);
	replace(numbers, list, { turn });
	total += numbers[199] + distance("kitten sitting on the mat", `sitting kitten ${turn}`);
}
console.log(
	total,
	keep.every((list) => list.every((entry) => typeof entry.turn === "number")),
);
