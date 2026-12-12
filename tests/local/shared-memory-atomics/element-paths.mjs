// Atomics element operations across the views and operands that take the
// int32 fast path and those that need full validation and coercion.
function attempt(operation) {
	try {
		const value = operation();
		return typeof value === "bigint" ? `${value}n` : value;
	} catch (error) {
		return error.constructor.name;
	}
}

function show(label, values) {
	console.log(`${label}: ${JSON.stringify(values)}`);
}

const kinds = [Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array];
for (const shared of [true, false]) {
	for (const Kind of kinds) {
		const Buffer = shared ? SharedArrayBuffer : ArrayBuffer;
		const view = new Kind(new Buffer(Kind.BYTES_PER_ELEMENT * 4));
		show(`${shared ? "shared" : "local"} ${Kind.name}`, [
			attempt(() => Atomics.store(view, 1, 300)),
			attempt(() => Atomics.load(view, 1)),
			attempt(() => Atomics.store(view, 3, -1)),
			attempt(() => Atomics.load(view, 3)),
			attempt(() => Atomics.store(view, 0, -0)),
			attempt(() => Object.is(Atomics.load(view, 0), 0)),
			attempt(() => Atomics.store(view, 2, 2 ** 32 + 5)),
			attempt(() => Atomics.load(view, 2)),
			attempt(() => Atomics.store(view, 2, 7.9)),
			attempt(() => Atomics.load(view, 2)),
			attempt(() => Atomics.load(view, 4)),
			attempt(() => Atomics.load(view, -1)),
			attempt(() => Atomics.store(view, 4, 1)),
		]);
	}
}

const calls = [];
const counted = (label, value) => ({
	valueOf() {
		calls.push(label);
		return value;
	},
});
const ints = new Int32Array(new SharedArrayBuffer(16));
show("coerced", [
	attempt(() => Atomics.store(ints, 1.9, 11)),
	attempt(() => Atomics.load(ints, "1")),
	attempt(() => Atomics.store(ints, counted("index", 2), counted("value", 12))),
	attempt(() => Atomics.load(ints, counted("load", 2))),
	attempt(() => Atomics.load(ints, 2 ** 32)),
	calls,
]);

const floats = new Float32Array(new SharedArrayBuffer(8));
const clamped = new Uint8ClampedArray(new SharedArrayBuffer(8));
const big = new BigInt64Array(new SharedArrayBuffer(16));
show("kinds", [
	attempt(() => Atomics.load(floats, 0)),
	attempt(() => Atomics.store(clamped, 0, 1)),
	attempt(() => Atomics.notify(new Int16Array(new SharedArrayBuffer(8)), 0)),
	attempt(() => Atomics.store(big, 1, 5n)),
	attempt(() => Atomics.load(big, 1)),
	attempt(() => Atomics.store(big, 1, 1)),
	attempt(() => Atomics.notify(big, 1, 1)),
	attempt(() => Atomics.wait(big, 1, 4n, 0)),
	attempt(() => Atomics.load({}, 0)),
]);

const local = new Int32Array(new ArrayBuffer(16));
const detached = new Int32Array(new ArrayBuffer(16));
detached.buffer.transfer();
show("detached", [
	attempt(() => Atomics.load(detached, 0)),
	attempt(() => Atomics.store(detached, 0, 1)),
	attempt(() => Atomics.notify(detached, 0)),
	attempt(() => Atomics.notify(local, 0, 1)),
	attempt(() => Atomics.wait(local, 0, 0, 0)),
]);

const resizable = new ArrayBuffer(16, { maxByteLength: 32 });
const tracking = new Int32Array(resizable);
const fixed = new Int32Array(resizable, 0, 4);
Atomics.store(tracking, 3, 9);
resizable.resize(32);
const grown = [
	attempt(() => Atomics.store(tracking, 7, 4)),
	attempt(() => Atomics.load(fixed, 3)),
];
resizable.resize(8);
show("resizable", [
	...grown,
	attempt(() => Atomics.load(tracking, 1)),
	attempt(() => Atomics.load(tracking, 3)),
	attempt(() => Atomics.load(fixed, 0)),
	attempt(() => Atomics.notify(fixed, 0)),
]);

const growable = new SharedArrayBuffer(8, { maxByteLength: 16 });
const growing = new Int32Array(growable);
growable.grow(16);
show("growable", [
	attempt(() => Atomics.store(growing, 3, 6)),
	attempt(() => Atomics.load(growing, 3)),
	attempt(() => Atomics.notify(growing, 3)),
	attempt(() => Atomics.wait(growing, 3, 6, 0)),
]);

const waits = new Int32Array(new SharedArrayBuffer(16));
show("notify counts", [
	attempt(() => Atomics.notify(waits, 0)),
	attempt(() => Atomics.notify(waits, 0, undefined)),
	attempt(() => Atomics.notify(waits, 0, -5)),
	attempt(() => Atomics.notify(waits, 0, 2)),
	attempt(() => Atomics.notify(waits, 0, Infinity)),
	attempt(() => Atomics.notify(waits, 0, 1.5)),
	attempt(() => Atomics.notify(waits, 0, "2")),
	attempt(() => Atomics.notify(waits, 4, 1)),
	attempt(() => Atomics.notify(waits, -1, 1)),
]);

calls.length = 0;
show("wait results", [
	attempt(() => Atomics.wait(waits, 1, 1)),
	attempt(() => Atomics.wait(waits, 1, 0, 0)),
	attempt(() => Atomics.wait(waits, 1, 0, 1)),
	attempt(() => Atomics.wait(waits, 1, "0", -5)),
	attempt(() => Atomics.wait(waits, 1, 2 ** 32, 0)),
	attempt(() => Atomics.wait(waits, 1, 0, counted("first timeout", 0))),
	attempt(() =>
		Atomics.wait(waits, counted("index", 1), counted("value", 1), counted("timeout", 0)),
	),
	attempt(() => Atomics.wait(waits, 4, 0, 0)),
	calls,
]);
