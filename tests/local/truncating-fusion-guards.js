const events = [];

function traced(label, value) {
	return {
		valueOf() {
			events.push(label);
			return value;
		},
	};
}

function hashElements(values) {
	let hash = 7;
	for (let index = 0; index < values.length; index++) hash = (hash + values[index]) | 0;
	return hash;
}

function mixElements(values) {
	let hash = 0;
	for (let index = 0; index < values.length; index++)
		hash = (values[index] - hash) ^ 0x5bd1e995;
	return hash;
}

function shiftTrunc(value, count) {
	return (Math.trunc(value) + count) << 3;
}

function powerPlusOne(x, y) {
	return (Math.pow(x, y) + 1) | 0;
}

function productOr(x, y, mask) {
	return (Math.imul(x, y) + 1) | mask;
}

function powerDifference(x, y, z) {
	return (Math.pow(x, y) - Math.pow(x, z)) >> 1;
}

function sumPairs(values) {
	let hash = 7;
	for (let index = 0; index + 1 < values.length; index++)
		hash = (hash + values[index] + values[index + 1]) | 0;
	return hash;
}

function mixPairs(values) {
	let hash = 0;
	for (let index = 0; index + 1 < values.length; index++)
		hash = (values[index] - hash + values[index + 1] - index) ^ 0x5bd1e995;
	return hash;
}

function powerSum(x, y, z) {
	return (Math.pow(x, y) + Math.pow(x, z) + 1) | 0;
}

function counterSteps(count) {
	let work = 0;
	let caught = 0;
	function step(index) {
		const previous = work & 7;
		work = (work + index + previous) | 0;
	}
	for (let index = 0; index < count; index++) {
		try {
			step(index * 65_521);
		} catch {
			caught++;
		}
	}
	return [work, caught];
}

function multiplicationResults(x, y) {
	const left = x | 0;
	const right = y | 0;
	const small = left * 3;
	const boundary = left * 2097152;
	const wide = left * right;
	const negative = left * -3;
	const bounded = (left & 65535) * (right & 65535);
	const signed = ((left & 7) - 3) * ((right & 7) - 3);
	return [
		small,
		(small + 1) | 0,
		boundary,
		(boundary - 1) | 0,
		wide,
		(wide + 1) | 0,
		bounded,
		(bounded + 1) | 0,
		Object.is(signed, -0),
		Object.is(negative, -0),
		Object.is(wide, -0),
	];
}

globalThis.hashElements = hashElements;
globalThis.mixElements = mixElements;
globalThis.shiftTrunc = shiftTrunc;
globalThis.powerPlusOne = powerPlusOne;
globalThis.productOr = productOr;
globalThis.powerDifference = powerDifference;
globalThis.sumPairs = sumPairs;
globalThis.mixPairs = mixPairs;
globalThis.powerSum = powerSum;
globalThis.counterSteps = counterSteps;

if (process.env.TRUNCATING_FUSION_CASE === "exact-integers") {
	console.log(
		powerPlusOne(3, 30),
		powerPlusOne(-3, 31),
		powerDifference(3, 25, 2),
		powerSum(3, 30, 31),
		powerSum(-2, 51, 50),
		counterSteps(4096),
	);
	process.exit(0);
}

const integers = Array.from({ length: 4096 }, (_, index) => (index * 2_654_435_761) | 0);
const wrapping = [2_147_483_647, 1, -2_147_483_648, -1, 2_147_483_647, 2_147_483_647];
const numbers = [
	1.5,
	-0,
	2 ** 40 + 3,
	-(2 ** 52),
	0.25,
	3,
	NaN,
	Infinity,
	-Infinity,
	2 ** 31,
];
const coercive = ["12", true, null, undefined, "x", [], [4], { valueOf: () => 9 }];
const traces = [traced("first", 3), traced("second", 2.5), traced("third", -4)];

const outputs = [];
for (const [left, right] of [
	[0, -3],
	[3, 1],
	[1, 3],
	[-2147483648, -2147483648],
	[2147483647, 4194305],
	[65537, -65537],
]) {
	outputs.push(multiplicationResults(left, right));
}
for (const values of [integers, wrapping, numbers, coercive, traces, []]) {
	outputs.push(
		hashElements(values),
		mixElements(values),
		sumPairs(values),
		mixPairs(values),
	);
}
for (const [x, y, z] of [
	[2, 51, 51],
	[2, 52, 52],
	[-2, 52, 51],
	[2, 53, 0],
	[2, 53, 1],
	[3, 33, 2],
	[1.5, 2, 1],
	[NaN, 1, 0],
	[2, 1024, 0],
]) {
	outputs.push(powerSum(x, y, z));
}
outputs.push(counterSteps(70_000));
for (const [value, count] of [
	[3, 4],
	[2.75, 1],
	[-2.5, 2],
	[2 ** 33 + 0.5, 1],
	[NaN, 5],
	[Infinity, 1],
	["7.9", "2"],
]) {
	outputs.push(shiftTrunc(value, count));
}
for (const [x, y] of [
	[2, 10],
	[2, 31],
	[2, 32],
	[2, 52],
	[-2, 51],
	[2, 53],
	[-2, 53],
	[2, 1024],
	[-0, 1],
	[3, 0.5],
	[-8, 1 / 3],
	["2", "3"],
]) {
	outputs.push(powerPlusOne(x, y));
}
for (const [x, y, mask] of [
	[65_537, 65_537, 0],
	[3, 7, 16],
	[-1, 1, 1.75],
	[5, 5, "8"],
	[5, 5, null],
	[5, 5, traced("mask", 32)],
	[2.9, 2 ** 33 + 5, 0],
	[-(2 ** 31), -1, 0],
	[NaN, 3, 0],
	[2 ** 53, 3.5, 0],
]) {
	outputs.push(productOr(x, y, mask));
}
for (const [x, y, z] of [
	[2, 32, 31],
	[2, 52, 0],
	[2, 52, 52],
	[-2, 51, 52],
	[-2, 52, 51],
	[2, 53, 0],
	[2, 53, 53],
	[2 ** 52 - 3, 1, 0],
	[2 ** 52 + 2, 1, 0],
	[7 - 2 ** 52, 1, 0],
	[2 ** 32 + 6.5, 1, 0],
	[1.5, 2, 1],
	[-0, 1, 3],
	[2, 1024, 0],
	[-2, 1025, 0],
	[NaN, 1, 0],
]) {
	outputs.push(powerDifference(x, y, z));
}
console.log(JSON.stringify({ outputs, events }));
