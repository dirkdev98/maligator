"use strict";
const inputs = [
	0,
	-0,
	1,
	-1,
	3,
	-3,
	4,
	-4,
	7,
	-8,
	2147483646,
	2147483647,
	-2147483647,
	-2147483648,
	2147483648,
	-2147483649,
	1.5,
	-1.5,
	4.25,
	-4.75,
	8.000000000000002,
	123456789012.625,
	-123456789012.625,
	4503599627370495.5,
	9007199254740993,
	-1e21,
	1e-300,
	NaN,
	Infinity,
	-Infinity,
];
const show = (value) => (Object.is(value, -0) ? "-0" : String(value));

let counter = 0;
const store = (value) => {
	counter = +value;
};
function boxedCounter() {
	return [counter % 4, counter % 1, counter % 3, counter % 2147483647];
}

function unboxedSum(value) {
	const scaled = value * 1;
	let total = 0;
	for (let step = 0; step < 3; step++) total += scaled % 4;
	return total;
}

const lines = [];
for (const input of inputs) {
	store(input);
	lines.push(
		[show(input), ...boxedCounter().map(show), show(unboxedSum(input))].join(" "),
	);
}
let turn = 0;
let path = 0;
function readTurn() {
	let out;
	let key = turn++ % 4;
	do {
		switch (key) {
			case 0:
				path += 1;
			default:
				out = key;
				key = -1;
			case 2:
				path += 2;
		}
		if (key < 0) continue;
		key = 3;
	} while (key >= 0);
	return out;
}
for (const start of [-6, 2147483645, -2147483649, 1.5]) {
	turn = start;
	const turns = [];
	for (let index = 0; index < 8; index++) turns.push(show(readTurn()));
	lines.push(turns.join(",") + " " + path);
}
console.log(lines.join("\n"));
