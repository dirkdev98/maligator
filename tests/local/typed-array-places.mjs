// Functions that get a typed array through a parameter, a captured variable, a property or a
// binding of the module, which then also get everything else that can be in such a place.
const print = (value) => {
	if (typeof value === "symbol") return "symbol";
	if (typeof value === "bigint") return `${value}n`;
	return Object.is(value, -0) ? "-0" : String(value);
};
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return error.constructor.name;
	}
};

function mixed(a, b, at) {
	let x = a[at] ^ b[at + 1];
	x = (x + a[at + 1]) | 0;
	x ^= b[at] >>> 3;
	x = (x + a[x & 3]) | 0;
	x = Math.imul(x ^ b[x & 3], 31);
	x = (x + a[(x >>> 5) & 3]) | 0;
	x ^= b[(x >>> 7) & 3] << 2;
	return (x + a[at] * 2 - b[at]) | 0;
}
// Enough steps with words for a version that keeps them past an int32.
function digest(a, at) {
	const wide = a[at] + a[at + 1];
	let x = (wide + a[0] + a[1]) | 0;
	x = (x + a[2] - a[3]) >>> 0;
	x = (x ^ a[x & 3]) >>> 0;
	const share = (a[at] * 3 - a[1] / 2) % 1000;
	let last = a[(x >>> 4) & 3];
	if (x & 1) last = last % 7;
	return [wide, x, share, last, -a[at], a[at] - 2 ** 31].map(print).join();
}
function blend(a, at) {
	const x = a[at] * a[at + 1] + a[at + 2];
	const y = a[at] - a[at + 1] * 0.5;
	const z = (a[at + 2] + x) / (a[at + 1] + 1);
	return [x, y, z, a[at] | 0, a[at + 1] >>> 1, a[at] + y].map(print).join();
}
function gather(a, at) {
	return (
		print(a[at]) + print(a[at] + a[at + 1]) + print(a[at] * a[at + 1]) + print(-a[at])
	);
}
function put(a, at, value) {
	const before = a[at];
	a[at] = value;
	a[at + 1] = a[at] + value;
	return `${print(before)} ${print(a[at])} ${print(a[at + 1])}`;
}
function total(a, to) {
	let sum = 0;
	for (let i = 0; i < to; i++) sum += a[i];
	return print(sum);
}
function weigh(a, to) {
	let sum = 0;
	for (let i = 0; i < to; i++) {
		if (a[i] > 2) sum += a[(i * 3) & 3] * 2;
		else sum -= a[i];
	}
	return print(sum);
}
function smear(a, to, value) {
	for (let i = 0; i < to; i++) a[i] = value + i;
	return [a[0], a[1], a[to - 1], a.length].map(print).join();
}
function passing(a, b, at) {
	return mixed(a, b, at) + mixed(b.subarray?.(0) ?? b, a, at);
}

const ints = () => Int32Array.of(5, -7, 2 ** 31 - 1, -(2 ** 31), 9, 0);
const words = () => Uint32Array.of(2 ** 32 - 1, 3, 2 ** 31, 7, 1, 0);
const reals = () => Float64Array.of(0.5, -0, NaN, 1e300, Infinity, 3);

class Digest {
	state = new Uint32Array(6);
	bytes = new Uint8Array(8);
	constructor(state) {
		if (state !== undefined) this.state = state;
	}
	mix(at) {
		let x = this.state[at] ^ this.state[at + 1];
		x = (x + this.state[2]) | 0;
		x ^= this.state[3] >>> 1;
		x = (x + this.state[x & 3]) | 0;
		x ^= this.state[(x >>> 3) & 3] << 1;
		x = (x - this.state[(x >>> 6) & 3]) | 0;
		x ^= this.state[(x >>> 9) & 3];
		this.state[at] = x + this.bytes[at];
		return `${print(x)} ${print(this.state[at])}`;
	}
}

let current = new Float64Array(6);
const table = (() => Uint32Array.of(1, 2, 3, 4, 5, 6))();
function look(at) {
	return print(table[at] + table[at + 1] + current[at] * current[at + 1]);
}
function capturing(first, other) {
	let held = new Int32Array(6);
	if (other !== undefined) held = other;
	const step = (at) => mixed(held, first, at) + (held[at] | 0);
	const store = (at, value) => put(held, at, value);
	return `${step(0)} ${store(1, 6.5)} ${step(1)} ${store(9, 1)}`;
}

// The kinds that the module knows.
console.log(
	mixed(ints(), ints(), 0),
	mixed(ints(), ints(), 1),
	passing(ints(), ints(), 1),
);
console.log(
	gather(reals(), 0),
	gather(reals(), 2),
	put(ints(), 1, 3.7),
	put(ints(), 1, 2 ** 31),
);
console.log(digest(words(), 0), digest(words(), 2), blend(reals(), 0), blend(reals(), 3));
console.log(total(reals(), 1), weigh(reals(), 6), smear(ints(), 6, 2 ** 31 - 2));
console.log(new Digest().mix(0), new Digest(words()).mix(1), capturing(ints()));

class Derived extends Int32Array {
	at() {
		return 1;
	}
}
const detached = () => {
	const view = ints();
	structuredClone(view.buffer, { transfer: [view.buffer] });
	return view;
};
const others = JSON.parse(
	`[[1, 2, 3, 4, 5, 6], [1.5, -2.5, 1e10, 0, 7, 8], ["1", "x", null, true, 5, 6],
	[-0, -1, 4294967295, 4294967296, -2147483648, 2147483648]]`,
);
const strangers = {
	int32: ints,
	uint32: words,
	float64: reals,
	uint8: () => Uint8Array.of(255, 1, 2, 3, 4, 5),
	clamped: () => Uint8ClampedArray.of(255, 1, 2, 3, 4, 5),
	int16: () => Int16Array.of(-1, 2, 3, 4, 5, 6),
	float32: () => Float32Array.of(0.1, 0.2, 3, 4, 5, 6),
	bigint: () => BigInt64Array.of(1n, 2n, 3n, 4n, 5n, 6n),
	derived: () => Derived.from([1, 2, 3, 4, 5, 6]),
	short: () => Int32Array.of(4),
	detached,
	resizable: () => {
		const buffer = new ArrayBuffer(24, { maxByteLength: 48 });
		const view = new Int32Array(buffer);
		view.set([1, 2, 3, 4, 5, 6]);
		buffer.resize(12);
		return view;
	},
	numbers: () => others[0].slice(),
	fractions: () => others[1].slice(),
	edges: () => others[3].slice(),
	texts: () => others[2].slice(),
	holes: () => {
		const list = others[0].slice();
		delete list[1];
		return list;
	},
	string: () => String(123456),
	object: () => ({
		0: 4,
		1: 5,
		get 2() {
			return 6;
		},
		3: { valueOf: () => 7 },
		length: 4,
	}),
	proxy: () =>
		new Proxy(ints(), { get: (target, key) => (key === "0" ? 11 : target[key]) }),
	arguments: () =>
		(function () {
			return arguments;
		})(1, 2, 3, 4, 5, 6),
	frozen: () => Object.freeze(others[0].slice()),
	number: () => 5,
	undefined: () => undefined,
	null: () => null,
};
for (const [name, make] of Object.entries(strangers)) {
	const rows = [
		() => mixed(make(), ints(), 0),
		() => mixed(ints(), make(), 1),
		() => passing(make(), make(), 0),
		() => gather(make(), 0),
		() => gather(make(), 4),
		() => digest(make(), 0),
		() => digest(make(), 2),
		() => digest(make(), 4),
		() => blend(make(), 0),
		() => blend(make(), 2),
		() => put(make(), 0, 300.5),
		() => put(make(), 5, -1),
		() => put(make(), 2, "12"),
		() => put(make(), 2, { valueOf: () => 2 ** 32 + 5 }),
		() => total(make(), 6),
		() => total(make(), 8),
		() => weigh(make(), 5),
		() => smear(make(), 6, 0.25),
		() => new Digest(make()).mix(0),
		() => capturing(make(), make()),
		() => {
			current = make();
			return look(1);
		},
	];
	for (const [row, run] of rows.entries()) console.log(name, row, attempt(run));
}
for (const key of [
	-1,
	1.5,
	"1",
	"01",
	NaN,
	-0,
	2 ** 32,
	"length",
	undefined,
	Symbol.iterator,
])
	console.log(
		print(key),
		attempt(() => gather(reals(), key)),
		attempt(() => put(ints(), key, 1)),
	);

// What a loop has checked can change under it.
function drain(a, buffer) {
	let sum = 0;
	for (let i = 0; i < 6; i++) {
		sum += a[i] ?? 1000;
		if (i === 2) buffer.resize(0);
	}
	return sum;
}
const shrinking = new ArrayBuffer(24, { maxByteLength: 24 });
console.log(
	drain(new Int32Array(shrinking).fill(3), shrinking),
	drain(ints(), new ArrayBuffer(8, { maxByteLength: 8 })),
);
