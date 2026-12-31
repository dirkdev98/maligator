const show = (value) =>
	Object.is(value, -0) ? "-0" : typeof value === "bigint" ? `${value}n` : String(value);
const attempt = (name, run) => {
	let result;
	try {
		result = show(run());
	} catch (error) {
		result = `${error.name}: ${error.message}`;
	}
	console.log(name, result);
};

// Only the error names what a destructuring takes from a value without properties.
const one = (value) => {
	const { first } = value;
	return first;
};
const nested = (value) => {
	const {
		first,
		second: { third },
	} = value;
	return `${first} ${third}`;
};
const pattern = ({ a, b = 2 }, [c]) => a + b + c;
const rest = (value) => {
	const { a, ...others } = value;
	return JSON.stringify(others);
};
const assigned = (value) => {
	let p;
	({ p } = value.inner);
	return p;
};
const computed = (key, value) => {
	const { [key]: found } = value;
	return found;
};
class Holder {
	read() {
		const { buffer } = this;
		return buffer;
	}
}
for (let round = 0; round < 3; round++) {
	attempt("one", () => one({ first: 1 }));
	attempt("one of null", () => one(null));
	attempt("one of undefined", () => one(undefined));
	attempt("one of a number", () => one(5));
	attempt("nested", () => nested({ first: 1, second: { third: 3 } }));
	attempt("nested without second", () => nested({ first: 1 }));
	attempt("nested null", () => nested({ first: 1, second: null }));
	attempt("pattern", () => pattern({ a: 1 }, [3]));
	attempt("rest", () => rest({ a: 1, b: 2 }));
	attempt("rest of null", () => rest(null));
	attempt("assigned", () => assigned({ inner: { p: 1 } }));
	attempt("assigned undefined", () => assigned({}));
	attempt("computed", () => computed("k", { k: 4 }));
	attempt("computed of null", () => computed("k", null));
	attempt("receiver", () => new Holder().read.call({ buffer: 7 }));
	attempt("receiver undefined", () => new Holder().read.call(undefined));
}
for (let round = 0; round < 200; round++)
	attempt(round, () => one(round % 2 ? null : undefined));

// A writer that steps its position and compares it with a limit from outside.
let limit = 4;
class Writer {
	constructor(buffer, pos) {
		this.buffer = buffer;
		this.pos = pos;
		this.flushes = 0;
	}
	write(byte) {
		const { buffer } = this;
		buffer[this.pos++] = byte;
		if (this.pos === limit) {
			this.flushes++;
			this.pos = 0;
		}
		return this.pos;
	}
}
const makers = {
	bytes: () => new Uint8Array(4),
	clamped: () => new Uint8ClampedArray(4),
	doubles: () => new Float64Array(4),
	array: () => [],
	object: () => ({}),
	frozen: () => Object.freeze([1, 2, 3, 4]),
	string: () => "abcd",
	proxy: () =>
		new Proxy([], {
			set(target, key, value) {
				target[key] = `set ${value}`;
				return true;
			},
		}),
	empty: () => new Uint8Array(0),
};
const starts = {
	zero: 0,
	negative: -1,
	minusZero: -0,
	half: 0.5,
	last: 3,
	top: 2147483647,
	above: 4294967295,
	string: "2",
	bigint: 1n,
	missing: undefined,
	nothing: null,
	yes: true,
	object: {
		valueOf() {
			return 2;
		},
	},
};
const writer = new Writer(new Uint8Array(4), 0);
for (let round = 0; round < 5000; round++) writer.write(round & 255);
console.log(Array.from(writer.buffer).join(), writer.pos, writer.flushes);
const limits = [4, 4.5, -0, 1n, "3", NaN, 2147483648, undefined];
for (const [kind, make] of Object.entries(makers))
	for (const [name, start] of Object.entries(starts))
		for (const given of limits) {
			limit = given;
			const written = new Writer(make(), start);
			attempt(`${kind} ${name} ${show(given)}`, () => {
				for (const byte of [1, 300, -7, 2.5, "9", 11]) written.write(byte);
				return written.pos;
			});
			const { buffer } = written;
			console.log(
				typeof buffer === "string" ? buffer : JSON.stringify(Object.entries(buffer)),
				written.flushes,
			);
		}

// Neither side of a strict comparison with one Number has to be one.
const same = (left, right) => left === right + 1;
const differ = (left, right) => right * 2 !== left;
const values = [0, -0, 1, 2, 1.5, NaN, 2147483647, 2147483648, "1", 1n, true, null, {}];
for (const left of values)
	for (const right of [-1, 0, -0, 0.5, 0.75, 1, NaN, 2147483646, 2147483647, 1073741824])
		console.log(show(left), show(right), same(left, right), differ(left, right));
