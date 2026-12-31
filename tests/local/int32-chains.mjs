const log = [];
const show = (value) =>
	Object.is(value, -0) ? "-0" : typeof value === "bigint" ? `${value}n` : String(value);
const report = (name, run) => {
	let result;
	try {
		result = show(run());
	} catch (error) {
		result = `${error.name}`;
	}
	log.push(`${name}: ${result}`);
};

const EDGES = [
	0,
	1,
	-1,
	7,
	0x7fffffff,
	-0x80000000,
	0x40000000,
	-0x40000000,
	0x9e3779b9 | 0,
	123456789,
];

function mixed(a, b, c) {
	a |= 0;
	b |= 0;
	c |= 0;
	for (let i = 0; i < 40; i++) {
		a = (a + b + 0x9e3779b9) | 0;
		c = (c ^ a) | 0;
		c = (c << 16) | (c >>> 16);
		b = (b - c) | 0;
		b = ((b * 31 + a) | 0) ^ (c >>> 3);
		b = (b >>> 7) ^ (b << 25);
		a = (Math.imul(a, 5) + (c & 0xffff) + (i << 4)) | 0;
	}
	return `${a} ${b} ${c}`;
}

// The sum is past an int32 when the element after it turns out to be no integer.
function sumThenElement(a, b, elements, at) {
	a |= 0;
	b |= 0;
	let last = 0;
	for (let i = 0; i < at.length; i++) last = (a + b + elements[at[i]]) | 0;
	return last;
}

function productThenElement(a, elements, at) {
	a |= 0;
	let last = 0;
	for (let i = 0; i < at.length; i++) last = (a * 65535 - elements[at[i]]) | 0;
	return last;
}

function twoSums(a, b, c, d) {
	a |= 0;
	b |= 0;
	c |= 0;
	d |= 0;
	return (a + b - (c - d)) | 0;
}

const nearLimit = (a, b) => ((a | 0) * (b & 0x1fffff) + (a | 0)) | 0;
const pastLimit = (a, b) => ((a | 0) * (b | 0) + (a | 0)) | 0;
const zeroed = (a, b) => (((a | 0) + (b | 0)) * 0 + (a | 0)) | 0;
const shared = (a, b) => {
	const sum = (a | 0) + (b | 0);
	return `${sum | 0} ${sum}`;
};
const remainder = (a, b) => (((a | 0) + (b | 0)) % 1000) | 0;
const compared = (a, b) => ((a | 0) + (b | 0) > 0x7fffffff ? 1 : 0);

const rotate = (x) => (x << 5) | (x >>> 27);
const rotateXor = (x) => (x >>> 11) ^ (x << 21);
const rotateInt = (x) => ((x | 0) << 5) | ((x | 0) >>> 27);
const rotateNumber = (x) => {
	const value = +x;
	return (value << 5) | (value >>> 27);
};
const rotateOther = (x, y) => ((x | 0) << 5) | ((y | 0) >>> 27);
const rotateUneven = (x) => ((x | 0) << 5) | ((x | 0) >>> 26);
const rotateNone = (x) => ((x | 0) << 32) | ((x | 0) >>> 0);
// A shift takes such a count for 0, so these shift by 5 and by 7 alone.
const rotateByNoNumber = (x) => {
	const value = +x;
	return (value << NaN) | (value >>> 5);
};
const rotateByHuge = (x) => {
	const value = +x;
	return (value << (2 ** 58)) ^ (value >>> 7);
};
const rotateHalfKept = (x) => {
	const value = x | 0;
	const low = value << 9;
	return ((low | (value >>> 23)) + low) | 0;
};

const joinHalves = (high, low) => (high << 5) | (low >>> 27);
const joinHalvesBackwards = (high, low) => (low >>> 11) ^ (high << 21);
const joinNumbers = (high, low) => {
	const [x, y] = [+high, +low];
	return (x << 14) | (y >>> 18);
};

function shiftsJoined(a, b) {
	a |= 0;
	b |= 0;
	let sum = 0;
	for (let i = 0; i < 6; i++) {
		a ^= a >>> 3;
		sum = (sum + (b ^ (a << 7))) | 0;
		b = (b | (a >> 5)) ^ i;
		sum ^= ((a >>> 8) & 255) + ((b >> 24) & 255) + ((b >> 4) & 0xf);
		sum = (sum & (b >>> 1)) ^ ((a >> 30) & 0xf);
		a = (a << 1) & 0xffff & (b >>> 0);
		sum += (a >>> 0) & 0xffffffff;
		a = (a ^ (sum << 3) ^ (sum >>> 9)) | 0;
	}
	return `${a} ${b} ${sum}`;
}

for (const a of EDGES)
	for (const b of EDGES) {
		log.push(shiftsJoined(a, b));
		log.push(mixed(a, b, a ^ b), twoSums(a, b, b, a), twoSums(a, a, b, ~b));
		log.push(
			[nearLimit, pastLimit, zeroed, shared, remainder, compared, rotateOther]
				.map((f) => show(f(a, b)))
				.join(" "),
		);
	}

const words = new Int32Array(8).map((_, i) => 0x7ffffff0 + i);
const strangers = [
	1,
	0.5,
	-0.5,
	"5",
	undefined,
	null,
	4294967296.75,
	NaN,
	{ valueOf: () => 0.25 },
];
const many = Array.from({ length: 200 }, (_, i) => i % 8);
for (const a of EDGES)
	for (const b of [0x7fffffff, -0x80000000, 5]) {
		log.push(sumThenElement(a, b, words, many), productThenElement(a, words, many));
		for (let at = 0; at < strangers.length; at++) {
			report(`sum ${a} ${b} ${at}`, () => sumThenElement(a, b, strangers, [0, 0, at]));
			report(`product ${a} ${at}`, () => productThenElement(a, strangers, [0, 0, at]));
		}
		report("sum bigint", () => sumThenElement(a, b, [1, 1n], [0, 1]));
	}

let conversions = 0;
const counted = { valueOf: () => 0x12345678 + conversions++ };
for (const rotated of [
	rotate,
	rotateXor,
	rotateInt,
	rotateNumber,
	rotateUneven,
	rotateNone,
	rotateByNoNumber,
	rotateByHuge,
	rotateHalfKept,
])
	for (const value of [
		...EDGES,
		0.5,
		-1.5,
		2 ** 31,
		2 ** 32 + 5,
		2 ** 53,
		1e300,
		NaN,
		-Infinity,
		"77",
		"x",
		true,
		null,
		undefined,
		5n,
		counted,
		Symbol.iterator,
	])
		report(rotated.name, () => rotated(value));
log.push(conversions);

const order = [];
const told = (name, value) => ({
	valueOf() {
		order.push(name);
		return value;
	},
});
const OPERANDS = [
	() => 0x12345678,
	() => -7.5,
	() => "9",
	() => 3n,
	() => told("object", 0x7654321),
	() => told("bigint", 7n),
	() => Symbol.iterator,
];
for (const join of [joinHalves, joinHalvesBackwards, joinNumbers])
	for (const high of OPERANDS)
		for (const low of OPERANDS) {
			report(join.name, () => join(high(), low()));
			log.push(order.splice(0).join());
		}

console.log(log.join("\n"));
