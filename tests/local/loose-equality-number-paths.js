"use strict";

// Operands come from one mixed array, so every comparison site below sees values of
// unknown kind and must keep both the Number path and the generic coercion.
let coercions = 0;
const counted = {
	valueOf() {
		coercions++;
		return 1;
	},
};
const textual = {
	valueOf: undefined,
	toString() {
		coercions++;
		return "1.5";
	},
};
const values = [
	0,
	-0,
	1,
	1.5,
	NaN,
	Infinity,
	-Infinity,
	2 ** 31,
	-(2 ** 53),
	"0",
	"1",
	"1.5",
	"",
	" \n",
	"NaN",
	"Infinity",
	"0x10",
	"abc",
	null,
	undefined,
	true,
	false,
	0n,
	1n,
	-1n,
	2n ** 64n,
	counted,
	textual,
	[],
	[1],
	Symbol.for("one"),
];

function looseEqual(left, right) {
	return left == right;
}

function looseNotEqual(left, right) {
	return left != right;
}

function looseEqualBranch(left, right) {
	if (left == right) return 1;
	return 0;
}

function looseNotEqualBranch(left, right) {
	if (left != right) return 1;
	return 0;
}

const rows = [];
for (let i = 0; i < values.length; i++) {
	let row = "";
	for (let j = 0; j < values.length; j++) {
		const equal = looseEqual(values[i], values[j]);
		const notEqual = looseNotEqual(values[i], values[j]);
		const consistent =
			equal !== notEqual &&
			looseEqualBranch(values[i], values[j]) === (equal ? 1 : 0) &&
			looseNotEqualBranch(values[i], values[j]) === (notEqual ? 1 : 0);
		row += consistent ? (equal ? "1" : "0") : "!";
	}
	rows.push(row);
}
console.log(rows.join("\n"));
console.log("coercions", coercions);

const throwing = {
	valueOf() {
		throw new RangeError("valueOf ran");
	},
};
for (const operand of [1, "1", 1n, null, undefined, throwing]) {
	try {
		console.log(
			"throwing ==",
			looseEqual(throwing, operand),
			looseNotEqual(operand, throwing),
		);
	} catch (error) {
		console.log("throwing ==", error.constructor.name, error.message);
	}
}

// A state field compared against module constants, as a scheduler would.
const RUNNABLE = 1;
let SUSPENDED_RUNNABLE;
SUSPENDED_RUNNABLE = 2 | RUNNABLE;
class Task {
	constructor(state) {
		this.state = state;
	}
}
const tasks = [3, 1, 2.5, "3", NaN, -0, 0, null, counted].map((state) => new Task(state));
let hits = 0;
for (let round = 0; round < 2000; round++) {
	for (const task of tasks) {
		if (task.state == SUSPENDED_RUNNABLE) hits++;
		if (task.state != RUNNABLE) hits += 2;
	}
}
console.log("hits", hits, "coercions", coercions);

// Comparisons with a literal, by strings that are and aren't the same object as it.
const spelled = (text) => text.split("").join("");
const literals = {
	word: [(value) => value == "abc", (value) => (value != "abc" ? 1 : 0)],
	digits: [(value) => "1" == value, (value) => ("1" != value ? 1 : 0)],
	decimal: [(value) => value == "1.5", (value) => (value != "1.5" ? 1 : 0)],
	nothing: [(value) => value == "", (value) => (value != "" ? 1 : 0)],
};
const texts = ["abc", "abd", "ab", "1", "1.5", ""].flatMap((text) => [
	text,
	spelled(text),
	new String(text),
]);
for (const [name, [equal, unequal]] of Object.entries(literals)) {
	let row = "";
	for (const value of [...values, ...texts])
		row += equal(value) === (unequal(value) === 0) ? (equal(value) ? "1" : "0") : "!";
	console.log(name, row);
}
try {
	console.log(literals.word[0](throwing));
} catch (error) {
	console.log("throwing literal", error.message);
}
console.log("coercions", coercions);
