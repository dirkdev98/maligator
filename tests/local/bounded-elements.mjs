// Accesses whose keys can't be past a certain index share one comparison with the length of
// the array. Each function here gets the typed array that it most likely has and then others:
// shorter ones, other kinds, Arrays with and without holes, and what throws.

const lines = [];
const show = (value) =>
	typeof value === "bigint" ? `${value}n` : Object.is(value, -0) ? "-0" : String(value);
const report = (name, run) => {
	let result;
	try {
		result = run();
	} catch (error) {
		result = error.name;
	}
	lines.push(`${name}: ${show(result)}`);
};

const fill = (array) => {
	for (let at = 0; at < array.length; at++) array[at] = (at + 1) * 0x9e3779b1;
	return array;
};

/** Constant keys, read and written in one block, the largest not first. */
function mix(state) {
	let a = state[0] ^ state[1];
	let b = state[2] + state[7];
	a = (a << 7) ^ state[3] ^ (b >>> 3);
	b = (b ^ state[4] ^ a) + state[5];
	state[6] = a;
	state[1] = b;
	state[0] = state[6] ^ state[1];
	return (a ^ b ^ state[0]) | 0;
}

/** Keys that a mask bounds. */
function boxes(box, word) {
	let sum = box[word >>> 24];
	sum = (sum + box[0x10 | ((word >> 16) & 0xf)]) | 0;
	sum ^= box[(word >> 8) & 0xff];
	return (sum + box[word & 0xff]) | 0;
}

/** The first comparison is only for one way through, so the other one has its own. */
function eitherWay(from, flag) {
	let sum = 0;
	if (flag) sum = (from[0] * 3) ^ from[1] ^ from[2];
	else sum = (from[3] * 5) ^ from[2];
	return sum ^ from[1] ^ from[6];
}

/** Elements that take more than an int32, and fractions. */
function weigh(from, by) {
	const total = from[0] * by + from[1] * by + from[2] * by + from[3];
	from[2] = total;
	from[3] = by;
	return total + from[2] + from[3];
}

/** A loop with an Array, whose elements can be anything. */
function walk(steps, turns) {
	let sum = 0;
	for (let turn = 0; turn < turns; turn++) {
		sum += steps[0] * turn + steps[1];
		sum -= steps[turn & 3];
		if (turn === 40) steps[1] = 0.5;
	}
	return sum;
}

/** Keys from a result of `>>>` past int32, which the next operator reads as negative. */
function signs(state, other, word, mask) {
	let sum = (other[0] * 2) ^ (other[1] * 3) ^ (other[2] * 4) ^ (other[3] * 5);
	sum ^= (other[4] * 6) ^ (other[5] * 7) ^ (other[6] * 8) ^ (other[7] * 9);
	const at = ((word >>> 0) & mask) >>> 28;
	sum ^= state[7] ^ (state[4] * 7);
	sum ^= state[at] * 3;
	state[at] = sum;
	return sum | 0;
}

/** The same with a key that can be negative. */
function before(state, other, word) {
	let sum = (other[0] * 2) ^ (other[1] * 3) ^ (other[2] * 4) ^ (other[3] * 5);
	sum ^= (other[4] * 6) ^ (other[5] * 7) ^ (other[6] * 8) ^ (other[7] * 9);
	const at = (word >>> 0) >> 29;
	sum ^= state[7] ^ (state[4] * 7);
	sum ^= state[at] * 3;
	state[at] = sum;
	return sum | 0;
}

/** Stores past the end of a shorter array, between reads that find their elements. */
function beyond(state, turns) {
	let sum = 0;
	for (let turn = 0; turn < turns; turn++) {
		state[9] = sum;
		sum = (sum + state[0] + state[1]) | 0;
		if (turn & 1) sum ^= state[2] + state[3];
		else state[11] = sum;
		state[turn & 15] = sum;
	}
	return sum;
}

/** Stores through one array show in reads of the other. */
function overlap(words, bytes) {
	words[0] = 0x01020304;
	words[1] = words[0] ^ bytes[0] ^ (bytes[1] << 8);
	bytes[4] = 0xff;
	return words[1] ^ words[0] ^ bytes[4] ^ bytes[5];
}

mix(new Uint32Array(8));
boxes(new Int32Array(256), 0x12345678);
eitherWay(new Uint32Array(8), true);
weigh(new Float64Array(8), 1.5);
walk([1, 2, 3, 4], 8);
signs(new Uint32Array(16), new Uint32Array(8), 5, 7);
before(new Uint32Array(16), new Uint32Array(8), 5);
beyond(new Uint32Array(16), 3);
const shared = new ArrayBuffer(32);
overlap(new Uint32Array(shared), new Uint8Array(shared));

const lengths = [0, 1, 3, 7, 8, 16, 256];
const kinds = [
	Uint32Array,
	Int32Array,
	Uint8Array,
	Int8Array,
	Uint8ClampedArray,
	Uint16Array,
	Int16Array,
	Float32Array,
	Float64Array,
	BigInt64Array,
	Array,
];
const eight = fill(new Uint32Array(8));
const holey = () => {
	const array = [1, 2, 3, 4, 5, 6, 7, 8];
	delete array[2];
	return array;
};
const detached = () => {
	const array = fill(new Uint32Array(8));
	structuredClone(array.buffer, { transfer: [array.buffer] });
	return array;
};
const shrinking = () => {
	const buffer = new ArrayBuffer(32, { maxByteLength: 64 });
	const array = fill(new Uint32Array(buffer));
	buffer.resize(12);
	return array;
};
const asking = () => {
	let asked = 0;
	return new Proxy(fill(new Array(8)), {
		get: (target, key) => (asked++, target[key] ?? asked),
	});
};
const others = {
	holey,
	detached,
	shrinking,
	asking,
	frozen: () => Object.freeze(fill(new Array(8))),
	text: () => "12345678",
	number: () => 12,
	nothing: () => null,
	texts: () => ["1", "2", "x", "4", "5", "6", "7", "8"],
	objects: () => [{ valueOf: () => 3 }, 2, { valueOf: () => 2.5 }, 1, 0, 1, 2, 3],
	large: () => [2 ** 40, -(2 ** 33), 0.1, -0, NaN, Infinity, 7, 8],
};
const runs = {
	mix: (make) => {
		const state = make();
		const first = mix(state);
		return [first, mix(state), ...Array.from(state, show).slice(0, 9)].join();
	},
	boxes: (make) => {
		const box = make();
		return [0, -1, 0x01020304, 0x00000000, 0x07000707]
			.map((word) => boxes(box, word))
			.join();
	},
	eitherWay: (make) => [eitherWay(make(), true), eitherWay(make(), false)].join(),
	weigh: (make) => {
		const from = make();
		return [weigh(from, 3), weigh(from, 0.1), weigh(from, -0)].map(show).join();
	},
	walk: (make) => walk(make(), 90),
	signs: (make) => {
		const state = make();
		return [5, 0x30000000, 0x7fffffff, -1, -0x10000000, 0x80000000, -5]
			.map((word) => signs(state, eight, word, -1) + before(state, eight, word))
			.concat(Array.from(state, show).slice(0, 16))
			.join();
	},
	beyond: (make) => {
		const state = make();
		return [beyond(state, 20), ...Array.from(state, show).slice(0, 16)].join();
	},
	overlap: (make) => overlap(make(), make()),
};
for (const [name, run] of Object.entries(runs)) {
	for (const Kind of kinds)
		for (const length of lengths)
			report(`${name} ${Kind.name} ${length}`, () => {
				const big = Kind === BigInt64Array;
				return run(() => (big ? new Kind(length).fill(3n) : fill(new Kind(length))));
			});
	for (const [other, make] of Object.entries(others))
		report(`${name} ${other}`, () => run(make));
}
for (const offset of [0, 4, 16])
	report(`overlap at ${offset}`, () => {
		const buffer = new ArrayBuffer(64);
		return overlap(new Uint32Array(buffer, offset), new Uint8Array(buffer));
	});
report("signs next to other elements", () => {
	const around = fill(new Uint32Array(24));
	signs(around.subarray(8, 16), eight, -1, -1);
	const sums = [0x80000000, -5, 9].map((word) =>
		before(around.subarray(8, 16), eight, word),
	);
	return [...sums, ...around].join();
});
console.log(lines.join("\n"));
