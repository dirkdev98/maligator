function render(value) {
	return Object.is(value, -0) ? "-0" : String(value);
}
function acoshNumber(value) {
	return Math.acosh(+value);
}
globalThis.acoshNumber = acoshNumber;
function exercise() {
	for (let value = -3.5; value <= 4; value += 0.25) {
		const evaluated = [
			["abs", Math.abs(value)],
			["floor", Math.floor(value)],
			["ceil", Math.ceil(value)],
			["round", Math.round(value)],
			["trunc", Math.trunc(value)],
			["sqrt", Math.sqrt(value)],
			["cbrt", Math.cbrt(value)],
			["sign", Math.sign(value)],
			["log", Math.log(value)],
			["log2", Math.log2(value)],
			["log10", Math.log10(value)],
			["exp", Math.exp(value)],
			["sin", Math.sin(value)],
			["cos", Math.cos(value)],
			["tan", Math.tan(value)],
			["asin", Math.asin(value)],
			["acos", Math.acos(value)],
			["atan", Math.atan(value)],
			["sinh", Math.sinh(value)],
			["cosh", Math.cosh(value)],
			["tanh", Math.tanh(value)],
			["asinh", Math.asinh(value)],
			["acosh", globalThis.acoshNumber(value)],
			["atanh", Math.atanh(value)],
			["log1p", Math.log1p(value)],
			["expm1", Math.expm1(value)],
			["fround", Math.fround(value)],
		];
		for (const [operation, result] of evaluated)
			console.log(operation, value, render(result));
	}
	const boundaries = [
		["min", "0-0", Math.min(0 / 0, 0 / 0)],
		["min", "0-1", Math.min(0 / 0, -(1 / 0))],
		["min", "0-2", Math.min(0 / 0, 1 / 0)],
		["min", "0-3", Math.min(0 / 0, -0)],
		["min", "0-4", Math.min(0 / 0, 0)],
		["min", "0-5", Math.min(0 / 0, -1)],
		["min", "0-6", Math.min(0 / 0, 1)],
		["min", "1-0", Math.min(-(1 / 0), 0 / 0)],
		["min", "1-1", Math.min(-(1 / 0), -(1 / 0))],
		["min", "1-2", Math.min(-(1 / 0), 1 / 0)],
		["min", "1-3", Math.min(-(1 / 0), -0)],
		["min", "1-4", Math.min(-(1 / 0), 0)],
		["min", "1-5", Math.min(-(1 / 0), -1)],
		["min", "1-6", Math.min(-(1 / 0), 1)],
		["min", "2-0", Math.min(1 / 0, 0 / 0)],
		["min", "2-1", Math.min(1 / 0, -(1 / 0))],
		["min", "2-2", Math.min(1 / 0, 1 / 0)],
		["min", "2-3", Math.min(1 / 0, -0)],
		["min", "2-4", Math.min(1 / 0, 0)],
		["min", "2-5", Math.min(1 / 0, -1)],
		["min", "2-6", Math.min(1 / 0, 1)],
		["min", "3-0", Math.min(-0, 0 / 0)],
		["min", "3-1", Math.min(-0, -(1 / 0))],
		["min", "3-2", Math.min(-0, 1 / 0)],
		["min", "3-3", Math.min(-0, -0)],
		["min", "3-4", Math.min(-0, 0)],
		["min", "3-5", Math.min(-0, -1)],
		["min", "3-6", Math.min(-0, 1)],
		["min", "4-0", Math.min(0, 0 / 0)],
		["min", "4-1", Math.min(0, -(1 / 0))],
		["min", "4-2", Math.min(0, 1 / 0)],
		["min", "4-3", Math.min(0, -0)],
		["min", "4-4", Math.min(0, 0)],
		["min", "4-5", Math.min(0, -1)],
		["min", "4-6", Math.min(0, 1)],
		["min", "5-0", Math.min(-1, 0 / 0)],
		["min", "5-1", Math.min(-1, -(1 / 0))],
		["min", "5-2", Math.min(-1, 1 / 0)],
		["min", "5-3", Math.min(-1, -0)],
		["min", "5-4", Math.min(-1, 0)],
		["min", "5-5", Math.min(-1, -1)],
		["min", "5-6", Math.min(-1, 1)],
		["min", "6-0", Math.min(1, 0 / 0)],
		["min", "6-1", Math.min(1, -(1 / 0))],
		["min", "6-2", Math.min(1, 1 / 0)],
		["min", "6-3", Math.min(1, -0)],
		["min", "6-4", Math.min(1, 0)],
		["min", "6-5", Math.min(1, -1)],
		["min", "6-6", Math.min(1, 1)],
		["max", "0-0", Math.max(0 / 0, 0 / 0)],
		["max", "0-1", Math.max(0 / 0, -(1 / 0))],
		["max", "0-2", Math.max(0 / 0, 1 / 0)],
		["max", "0-3", Math.max(0 / 0, -0)],
		["max", "0-4", Math.max(0 / 0, 0)],
		["max", "0-5", Math.max(0 / 0, -1)],
		["max", "0-6", Math.max(0 / 0, 1)],
		["max", "1-0", Math.max(-(1 / 0), 0 / 0)],
		["max", "1-1", Math.max(-(1 / 0), -(1 / 0))],
		["max", "1-2", Math.max(-(1 / 0), 1 / 0)],
		["max", "1-3", Math.max(-(1 / 0), -0)],
		["max", "1-4", Math.max(-(1 / 0), 0)],
		["max", "1-5", Math.max(-(1 / 0), -1)],
		["max", "1-6", Math.max(-(1 / 0), 1)],
		["max", "2-0", Math.max(1 / 0, 0 / 0)],
		["max", "2-1", Math.max(1 / 0, -(1 / 0))],
		["max", "2-2", Math.max(1 / 0, 1 / 0)],
		["max", "2-3", Math.max(1 / 0, -0)],
		["max", "2-4", Math.max(1 / 0, 0)],
		["max", "2-5", Math.max(1 / 0, -1)],
		["max", "2-6", Math.max(1 / 0, 1)],
		["max", "3-0", Math.max(-0, 0 / 0)],
		["max", "3-1", Math.max(-0, -(1 / 0))],
		["max", "3-2", Math.max(-0, 1 / 0)],
		["max", "3-3", Math.max(-0, -0)],
		["max", "3-4", Math.max(-0, 0)],
		["max", "3-5", Math.max(-0, -1)],
		["max", "3-6", Math.max(-0, 1)],
		["max", "4-0", Math.max(0, 0 / 0)],
		["max", "4-1", Math.max(0, -(1 / 0))],
		["max", "4-2", Math.max(0, 1 / 0)],
		["max", "4-3", Math.max(0, -0)],
		["max", "4-4", Math.max(0, 0)],
		["max", "4-5", Math.max(0, -1)],
		["max", "4-6", Math.max(0, 1)],
		["max", "5-0", Math.max(-1, 0 / 0)],
		["max", "5-1", Math.max(-1, -(1 / 0))],
		["max", "5-2", Math.max(-1, 1 / 0)],
		["max", "5-3", Math.max(-1, -0)],
		["max", "5-4", Math.max(-1, 0)],
		["max", "5-5", Math.max(-1, -1)],
		["max", "5-6", Math.max(-1, 1)],
		["max", "6-0", Math.max(1, 0 / 0)],
		["max", "6-1", Math.max(1, -(1 / 0))],
		["max", "6-2", Math.max(1, 1 / 0)],
		["max", "6-3", Math.max(1, -0)],
		["max", "6-4", Math.max(1, 0)],
		["max", "6-5", Math.max(1, -1)],
		["max", "6-6", Math.max(1, 1)],
		["cbrt", "fraction", Math.cbrt(0.25)],
		["log", "fraction", Math.log(0.25)],
		["log2", "fraction", Math.log2(0.25)],
		["log10", "fraction", Math.log10(0.25)],
		["exp", "fraction", Math.exp(0.25)],
		["sin", "fraction", Math.sin(0.25)],
		["cos", "fraction", Math.cos(0.25)],
		["tan", "fraction", Math.tan(0.25)],
		["asin", "fraction", Math.asin(0.25)],
		["acos", "fraction", Math.acos(0.25)],
		["atan", "fraction", Math.atan(0.25)],
		["sinh", "fraction", Math.sinh(0.25)],
		["cosh", "fraction", Math.cosh(0.25)],
		["tanh", "fraction", Math.tanh(0.25)],
		["asinh", "fraction", Math.asinh(0.25)],
		["acosh", "fraction", Math.acosh(0.25)],
		["atanh", "fraction", Math.atanh(0.25)],
		["log1p", "fraction", Math.log1p(0.25)],
		["expm1", "fraction", Math.expm1(0.25)],
		["round", 0, Math.round(0 / 0)],
		["round", 1, Math.round(-(1 / 0))],
		["round", 2, Math.round(1 / 0)],
		["round", 3, Math.round(-0)],
		["round", 4, Math.round(0)],
		["round", 5, Math.round(-5e-324)],
		["round", 6, Math.round(5e-324)],
		["round", 7, Math.round(-4503599627370496)],
		["round", 8, Math.round(4503599627370496)],
		["round", 9, Math.round(-4503599627370495.5)],
		["round", 10, Math.round(4503599627370495.5)],
		["round", 11, Math.round(-2.5)],
		["round", 12, Math.round(-1.5)],
		["round", 13, Math.round(-0.5000000000000001)],
		["round", 14, Math.round(-0.5)],
		["round", 15, Math.round(-0.49999999999999994)],
		["round", 16, Math.round(0.49999999999999994)],
		["round", 17, Math.round(0.5)],
		["round", 18, Math.round(0.5000000000000001)],
		["round", 19, Math.round(1.5)],
		["round", 20, Math.round(2.5)],
		["round", 21, Math.round(3)],
		["round", 22, Math.round(4)],
		["round", 23, Math.round(16)],
		["round", 24, Math.round(1e308)],
		["round", 25, Math.round(-1e308)],
		["sign", 0, Math.sign(0 / 0)],
		["sign", 1, Math.sign(-(1 / 0))],
		["sign", 2, Math.sign(1 / 0)],
		["sign", 3, Math.sign(-0)],
		["sign", 4, Math.sign(0)],
		["sign", 5, Math.sign(-5e-324)],
		["sign", 6, Math.sign(5e-324)],
		["sign", 7, Math.sign(-4503599627370496)],
		["sign", 8, Math.sign(4503599627370496)],
		["sign", 9, Math.sign(-4503599627370495.5)],
		["sign", 10, Math.sign(4503599627370495.5)],
		["fround", 0, Math.fround(0 / 0)],
		["fround", 1, Math.fround(-(1 / 0))],
		["fround", 2, Math.fround(1 / 0)],
		["fround", 3, Math.fround(-0)],
		["fround", 4, Math.fround(0)],
		["fround", 5, Math.fround(-5e-324)],
		["fround", 6, Math.fround(5e-324)],
		["fround", 7, Math.fround(-4503599627370496)],
		["fround", 8, Math.fround(4503599627370496)],
		["fround", 9, Math.fround(-4503599627370495.5)],
		["fround", 10, Math.fround(4503599627370495.5)],
		["floor", 0, Math.floor(0 / 0)],
		["floor", 1, Math.floor(-(1 / 0))],
		["floor", 2, Math.floor(1 / 0)],
		["floor", 3, Math.floor(-0)],
		["floor", 4, Math.floor(0)],
		["floor", 5, Math.floor(-5e-324)],
		["floor", 6, Math.floor(5e-324)],
		["floor", 7, Math.floor(-4503599627370496)],
		["floor", 8, Math.floor(4503599627370496)],
		["floor", 9, Math.floor(-4503599627370495.5)],
		["floor", 10, Math.floor(4503599627370495.5)],
		["ceil", 0, Math.ceil(0 / 0)],
		["ceil", 1, Math.ceil(-(1 / 0))],
		["ceil", 2, Math.ceil(1 / 0)],
		["ceil", 3, Math.ceil(-0)],
		["ceil", 4, Math.ceil(0)],
		["ceil", 5, Math.ceil(-5e-324)],
		["ceil", 6, Math.ceil(5e-324)],
		["ceil", 7, Math.ceil(-4503599627370496)],
		["ceil", 8, Math.ceil(4503599627370496)],
		["ceil", 9, Math.ceil(-4503599627370495.5)],
		["ceil", 10, Math.ceil(4503599627370495.5)],
		["trunc", 0, Math.trunc(0 / 0)],
		["trunc", 1, Math.trunc(-(1 / 0))],
		["trunc", 2, Math.trunc(1 / 0)],
		["trunc", 3, Math.trunc(-0)],
		["trunc", 4, Math.trunc(0)],
		["trunc", 5, Math.trunc(-5e-324)],
		["trunc", 6, Math.trunc(5e-324)],
		["trunc", 7, Math.trunc(-4503599627370496)],
		["trunc", 8, Math.trunc(4503599627370496)],
		["trunc", 9, Math.trunc(-4503599627370495.5)],
		["trunc", 10, Math.trunc(4503599627370495.5)],
		["abs", 0, Math.abs(0 / 0)],
		["abs", 1, Math.abs(-(1 / 0))],
		["abs", 2, Math.abs(1 / 0)],
		["abs", 3, Math.abs(-0)],
		["abs", 4, Math.abs(0)],
		["abs", 5, Math.abs(-5e-324)],
		["abs", 6, Math.abs(5e-324)],
		["abs", 7, Math.abs(-4503599627370496)],
		["abs", 8, Math.abs(4503599627370496)],
		["abs", 9, Math.abs(-4503599627370495.5)],
		["abs", 10, Math.abs(4503599627370495.5)],
		["sqrt", 0, Math.sqrt(0 / 0)],
		["sqrt", 1, Math.sqrt(-(1 / 0))],
		["sqrt", 2, Math.sqrt(1 / 0)],
		["sqrt", 3, Math.sqrt(-0)],
		["sqrt", 4, Math.sqrt(0)],
		["sqrt", 5, Math.sqrt(-5e-324)],
		["sqrt", 6, Math.sqrt(5e-324)],
		["sqrt", 7, Math.sqrt(-4503599627370496)],
		["sqrt", 8, Math.sqrt(4503599627370496)],
		["sqrt", 9, Math.sqrt(-4503599627370495.5)],
		["sqrt", 10, Math.sqrt(4503599627370495.5)],
	];
	for (const [operation, index, result] of boundaries)
		console.log(operation, "boundary", index, render(result));
}
function numericMath() {
	let checksum = 0;
	for (let index = 0; index < 65536; index++) {
		const value = (index % 10000) / 64 - 70;
		checksum =
			(checksum +
				Math.round(value) +
				Math.floor(value) +
				Math.ceil(value) +
				Math.trunc(value) +
				Math.abs(value) +
				Math.sqrt(value * value) +
				Math.sign(value) +
				Math.fround(value) +
				Math.min(value, 32) +
				Math.max(value, -32)) %
			1000000007;
	}
	return checksum;
}
exercise();
console.log("round loop", numericMath());

function scalarChains(left, right, shift) {
	const a = +left,
		b = +right;
	return [
		Math.round(Math.min(a * b, b % 7)),
		((a % b) & 255) + ((a << shift) >>> 0),
		!(a < b === (a !== b)),
		Math.sign(Math.max(a, -0)),
	];
}
for (const a of [
	-2147483649,
	-2147483648,
	-5e-324,
	-0,
	0,
	0.5,
	2147483647,
	2147483648,
	NaN,
	Infinity,
	-Infinity,
]) {
	for (const shift of [0, 31, 32, -1]) {
		console.log(
			"round chain",
			render(a),
			shift,
			scalarChains(a, 3, shift).map(render).join(","),
		);
	}
}
// Arguments that are not provably Numbers take the guarded kernel or the coercing call.
let coercions = 0;
const counted = {
	valueOf() {
		coercions++;
		return -2.5;
	},
};
function boxedMath(value, other) {
	return [
		Math.round(value),
		Math.floor(value),
		Math.abs(value),
		Math.max(value, other),
		Math.min(other, value),
	];
}
globalThis.boxedMath = boxedMath;
for (const [index, input] of [
	2.5,
	-2.5,
	-0,
	0 / 0,
	"3.5",
	null,
	true,
	counted,
].entries()) {
	console.log(
		"round boxed",
		index,
		globalThis
			.boxedMath(input, index % 2 === 0 ? -0 : 1.5)
			.map(render)
			.join(","),
	);
}
console.log("round boxed coercions", coercions);
// Min and max over one Number return it, signed zero and NaN included; an object
// argument still converts once per occurrence.
function sameExtremes(value) {
	const number = +value;
	const integer = value | 0;
	return [Math.min(number, number), Math.max(number, number), Math.max(integer, integer)];
}
for (const input of [-0, 0, 0 / 0, -(1 / 0), 2.5, -2147483649]) {
	console.log("min same", render(input), sameExtremes(input).map(render).join(","));
}
let extremeCoercions = 0;
const extremeCounted = {
	valueOf() {
		extremeCoercions++;
		return -0;
	},
};
console.log(
	"max same object",
	render(Math.max(extremeCounted, extremeCounted)),
	extremeCoercions,
);
