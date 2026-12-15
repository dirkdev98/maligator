function strictRetest(x, y) {
	if (x === 0) return 5;
	if (y) return x === 0 ? 1 : 2;
	return 3;
}

function strictNotRetest(x, y) {
	if (x !== "a") return 5;
	if (y) return x !== "a" ? 1 : 2;
	return 3;
}

function looseRetest(x, y) {
	if (x == 0) return 5;
	if (y) return x == 0 ? 1 : 2;
	return 3;
}

function truthyRetest(value, y) {
	if (value) return "a";
	if (y) return value ? "b" : "c";
	return "d";
}

function reassignedRetest(x, y) {
	if (x === 0) return 5;
	x = y;
	return x === 0 ? 1 : 2;
}

function perIteration(values) {
	let out = "";
	for (const value of values) {
		const hit = value === 2;
		if (hit) {
			out += "h";
			continue;
		}
		out += hit ? "x" : "m";
		if (value > 2) out += value === 2 ? "!" : ".";
	}
	return out;
}

function shiftingValue() {
	let calls = 0;
	return {
		valueOf() {
			return calls++ === 0 ? 1 : 0;
		},
	};
}

const object = {};
const inputs = [0, -0, 1, "0", "", NaN, null, undefined, 0n, object, [], [0], "a"];
const strict = [];
const truthy = [];
for (const input of inputs) {
	for (const flag of [true, false]) {
		strict.push(strictRetest(input, flag), strictNotRetest(input, flag));
		truthy.push(truthyRetest(input, flag));
	}
}
console.log(`strict ${strict.join("")}`);
console.log(`truthy ${truthy.join("")}`);
console.log(
	`loose ${looseRetest(shiftingValue(), true)} ${looseRetest([0], true)} ${looseRetest("1", true)}`,
);
console.log(
	`reassigned ${reassignedRetest(1, 0)} ${reassignedRetest(1, 1)} ${reassignedRetest(0, 1)}`,
);
console.log(`iteration ${perIteration([1, 2, 3, 2, 4])}`);
