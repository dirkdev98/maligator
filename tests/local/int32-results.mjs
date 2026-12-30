const log = [];
const show = (value) =>
	Object.is(value, -0) ? "-0" : typeof value === "bigint" ? `${value}n` : String(value);
const report = (name, run) => {
	try {
		log.push(`${name}: ${show(run())}`);
	} catch (error) {
		log.push(`${name}: ${error.name}`);
	}
};
const reportAll = (functions, values) => {
	for (const [name, run] of Object.entries(functions))
		for (const value of values) report(`${name} ${typeof value}`, () => run(value));
};

const INTEGERS = [
	0, 1, -1, 3, -7, 0x100, 0x3ff, 0x12345678, -0x12345678, 0x40000000, 0x7ffffffd,
	0x7fffffff, -0x7ffffffe, -0x80000000,
];
const NUMBERS = [
	...INTEGERS,
	-0,
	0.5,
	-2.75,
	2 ** 31,
	2 ** 32 + 9,
	2 ** 53 + 2,
	5e-324,
	-3 * 2 ** -1060,
	1e308,
	-Infinity,
	NaN,
];
const OTHERS = [
	"12",
	"x",
	true,
	null,
	undefined,
	7n,
	Symbol.iterator,
	{ valueOf: () => 9 },
];

// Every round overwrites an operand, and one of them is the first past an int32.
const climbs = {
	addRight(from) {
		let sum = from | 0;
		for (let i = 0; i < 9; i++) sum = sum + 0x1fffffff;
		return sum;
	},
	addSmall(from) {
		let sum = from | 0;
		for (let i = 0; i < 9; i++) sum += 1;
		return sum;
	},
	subtractSmall(from) {
		let sum = from | 0;
		for (let i = 0; i < 9; i++) sum -= 1;
		return sum;
	},
	addValue(from) {
		let sum = from | 0;
		const step = (from >> 3) | 1;
		for (let i = 0; i < 20; i++) sum = sum + step;
		return sum;
	},
	addToValue(from) {
		let sum = from | 0;
		const step = (from >> 3) | 1;
		for (let i = 0; i < 20; i++) sum = step + sum;
		return sum;
	},
	subtractValue(from) {
		let sum = from | 0;
		const step = (from >> 3) | 1;
		for (let i = 0; i < 20; i++) sum = sum - step;
		return sum;
	},
	subtractFromValue(from) {
		let sum = from | 0;
		const step = ~from >> 1;
		for (let i = 0; i < 5; i++) sum = step - sum;
		return sum;
	},
	double(from) {
		let sum = from | 0;
		for (let i = 0; i < 4; i++) sum = sum + sum;
		return sum;
	},
	multiply(from) {
		let product = from | 0;
		for (let i = 0; i < 5; i++) product = product * -3;
		return product;
	},
	square(from) {
		let product = from | 0;
		for (let i = 0; i < 3; i++) product = product * product;
		return product;
	},
	remainder(from) {
		let rest = from | 0;
		for (let i = 5; i > 2; i--) rest = rest % i;
		return rest;
	},
	negate(from) {
		let value = from | 0;
		for (let i = 0; i < 3; i++) value = -value;
		return value;
	},
	manyAtOnce(from) {
		let [a, b, c, d, e, f, g, h] = [1, 2, 3, 4, 5, 6, 7, 8].map((x) => (x * from) | 0);
		for (let i = 0; i < 9; i++) {
			a = a + b;
			b = b + c;
			c = d + c;
			d = e - d;
			e = e - f;
			f = f + 0x10000001;
			g = g + h;
			h = h - 0x7ffffff;
		}
		return [a, b, c, d, e, f, g, h].join();
	},
};
reportAll(climbs, INTEGERS);

// The same operations where nothing says that they give an int32.
const anything = {
	add: (x) => x + 0x7ffffff0,
	addSelf: (x) => x + x,
	subtract: (x) => x - 0x7ffffff0,
	multiply: (x) => x * 65537,
	multiplyLeft: (x) => 65537 * x,
	multiplyBigInt: (x) => 3n * x,
	multiplySelf: (x) => x * x,
	remainder: (x) => x % 1000,
	negate: (x) => -x,
	increment: (x) => ++x,
	decrement: (x) => x-- - x,
};
const quotients = {
	by1: (x) => x / 1,
	by2: (x) => x / 2,
	byMinus8: (x) => x / -8,
	byHalf: (x) => x / 0.5,
	by32Bits: (x) => x / 4294967296,
	bySmallestNormal: (x) => x / 2 ** -1022,
	bySmallest: (x) => x / 5e-324,
	byLargestInvertible: (x) => x / 2 ** 1022,
	byLargest: (x) => x / 2 ** 1023,
	by3: (x) => x / 3,
	by0: (x) => x / 0,
	byMinus0: (x) => x / -0,
	byInfinity: (x) => x / Infinity,
	byNaN: (x) => x / NaN,
	highWord: (x) => ((x >>> 0) / 4294967296) | 0,
	half: (x) => ((x | 0) / 2) | 0,
};
const masks = {
	and0: (x) => x & 0,
	andLow: (x) => x & 0xff,
	andMiddle: (x) => x & 0xff00,
	andSign: (x) => x & -0x80000000,
	andAll: (x) => x & -1,
	andAllButLow: (x) => x & ~7,
	andRepeated: (x) => x & 0xf0f0f0f0,
	andWrapped: (x) => x & 0xf000000f,
	andMixed: (x) => x & 0x12345678,
	andFraction: (x) => x & 511.75,
	or0: (x) => x | 0,
	orLeft: (x) => 0x300 | (x & 0xff),
	orSign: (x) => x | 0x80000000,
	orAll: (x) => x | -1,
	orMixed: (x) => 0x12345 | x,
	xor0: (x) => 0 ^ x,
	xorAll: (x) => -1 ^ x,
	xorLow: (x) => x ^ 1,
	xorRepeated: (x) => 0x55555555 ^ x,
	xorMixed: (x) => x ^ 0x9e3779b9,
	orBigInt: (x) => 6n | x,
};
for (const functions of [anything, quotients, masks])
	reportAll(functions, [...NUMBERS, ...OTHERS]);

// A rotation is one operation, which still converts an object once for each shift.
const rotateLeft = (x) => (x << 5) | (x >>> 27);
const rotateRight = (x) => (x >>> 27) | (x << 5);
for (const rotate of [rotateLeft, rotateRight])
	for (const answers of [
		[1, 0xf0000000],
		[0xf0000000, 1],
		[1n, 2],
		[2, 1n],
	]) {
		const asked = [];
		const value = {
			valueOf() {
				asked.push(answers[asked.length]);
				return asked.at(-1);
			},
		};
		report("rotated object", () => rotate(value));
		log.push(asked.map(show).join());
	}
for (const rotate of [rotateLeft, rotateRight])
	for (const last of [1, 2])
		report("rotated to a throw", () => {
			let conversions = 0;
			try {
				return rotate({
					valueOf() {
						if (++conversions === last) throw new RangeError();
						return 1;
					},
				});
			} catch (error) {
				// The frame of the rotation is at the shift that asked.
				return /:(\d+:\d+)\)?$/.exec(error.stack.split("\n")[2])[1];
			}
		});

const latin1 = "caf\xe9 \x00\xff";
const wide = "\u20ac\ud83d\ude00\uffff";
const texts = [
	latin1,
	wide,
	`${"-".repeat(40)}${latin1}`.slice(38),
	`${"-".repeat(40)}${wide}`.slice(38),
	"",
];
let rope = "";
for (let i = 0; i < 40; i++) rope += String.fromCharCode(i * 1700);
texts.push(rope);
const units = {
	each(text) {
		const seen = [];
		for (let i = -1; i <= text.length; i++) seen.push(text.charCodeAt(i));
		return seen.join();
	},
	hash(text) {
		let hash = 0;
		for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
		return hash;
	},
	compare(text) {
		let count = 0;
		for (let i = 0; i < 9; i++) if (text.charCodeAt(i) >= 0x80) count++;
		return count;
	},
};
reportAll(units, texts);

const bits = new Uint32Array([0, 1, 0x7fffffff, 0x80000000, 0xffffffff]);
const kinds = [Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array];
const elements = {
	each: (view) => {
		const seen = [];
		for (let i = 0; i < 5; i++) seen.push(view[i]);
		return seen.join();
	},
	sum: (view) => {
		let sum = 0;
		for (let i = 0; i < view.length; i++) sum += view[i];
		return sum;
	},
	mix: (view) => {
		let mix = 0;
		for (let i = 0; i < view.length; i++) mix = (mix << 1) ^ view[i];
		return mix;
	},
	lengths: (view) => view.length + view.byteLength * 0x10000000,
};
for (const Kind of kinds)
	for (const [name, run] of Object.entries(elements))
		for (let round = 0; round < 3; round++)
			report(`${name} ${Kind.name}`, () => run(new Kind(bits)));

console.log(log.join("\n"));
