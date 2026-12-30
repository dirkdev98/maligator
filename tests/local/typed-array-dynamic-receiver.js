// Views reach the reads through an opaque holder, so the compiler cannot prove their kind.
const kinds = [
	Int8Array,
	Uint8Array,
	Uint8ClampedArray,
	Int16Array,
	Uint16Array,
	Int32Array,
	Uint32Array,
	Float16Array,
	Float32Array,
	Float64Array,
	BigInt64Array,
	BigUint64Array,
];
const holders = [];
function hold(view) {
	holders.push({ view });
	return holders.length - 1;
}
function read(slot, index) {
	return holders[slot].view[index];
}
function write(slot, index, value) {
	holders[slot].view[index] = value;
}
function describe(value) {
	if (typeof value === "bigint") return `${value}n`;
	return Object.is(value, -0) ? "-0" : String(value);
}

const output = [];
for (const Buffer of [ArrayBuffer, SharedArrayBuffer]) {
	for (const Kind of kinds) {
		const big = Kind === BigInt64Array || Kind === BigUint64Array;
		const width = Kind.BYTES_PER_ELEMENT;
		const view = new Kind(new Buffer(9 * width), width, 8);
		const slot = hold(view);
		const values = big
			? [300n, -129n, 2n ** 63n + 3n, -(2n ** 63n) - 2n]
			: [300, -129, 70000.75, -0, NaN, 2 ** 40 + 3, -2147483648, 0.5];
		for (let index = 0; index < values.length; index++) write(slot, index, values[index]);
		const ignored = big ? 1n : 1;
		write(slot, 8, ignored);
		write(slot, 1.5, ignored);

		const reads = [];
		for (const index of [0, 1, 2, 3, 4, 5, 6, 7, -0, 8, -1, 1.5, 2 ** 32, NaN]) {
			reads.push(describe(read(slot, index)));
		}
		output.push(`${Buffer.name} ${Kind.name} ${reads.join(",")}`);
	}
}

const growable = new SharedArrayBuffer(8, { maxByteLength: 32 });
const grownThrough = structuredClone(growable);
const sharedFixed = hold(new Int32Array(growable, 0, 2));
const sharedTracking = hold(new Int32Array(growable, 4));
const beforeGrowth = read(sharedTracking, 2);
let coerced = 0;
write(sharedTracking, 2, {
	valueOf() {
		coerced++;
		grownThrough.grow(16);
		return 41;
	},
});
write(sharedFixed, 2, {
	valueOf() {
		coerced++;
		return 50;
	},
});
output.push(
	`grown ${beforeGrowth},${read(sharedTracking, 2)},${read(sharedFixed, 2)},${coerced}`,
);

const bigShared = hold(new BigInt64Array(new SharedArrayBuffer(8)));
write(bigShared, 0, { valueOf: () => -5n });
try {
	write(bigShared, 10, 7);
	output.push("out-of-bounds BigInt accepted a Number");
} catch (error) {
	output.push(`shared BigInt ${read(bigShared, 0)},${error.name}`);
}

const offset = new Int16Array(new ArrayBuffer(16), 4, 3);
offset[0] = -7;
offset[2] = 300;
const offsetSlot = hold(offset);
output.push(
	`offset ${read(offsetSlot, 0)},${read(offsetSlot, 2)},${read(offsetSlot, 3)}`,
);

Object.defineProperty(Int32Array.prototype, "1", {
	get: () => "prototype",
	configurable: true,
});
const prototypeSlot = hold(new Int32Array([4, 5]));
output.push(`prototype ${read(prototypeSlot, 1)},${read(prototypeSlot, 2)}`);
delete Int32Array.prototype[1];

const resizable = new ArrayBuffer(16, { maxByteLength: 32 });
const fixed = new Uint32Array(resizable, 0, 4);
fixed[3] = 4000000000;
const fixedSlot = hold(fixed);
const tracking = new Uint32Array(resizable);
const trackingSlot = hold(tracking);
output.push(`resizable ${read(fixedSlot, 3)},${read(trackingSlot, 3)}`);
resizable.resize(8);
write(fixedSlot, 0, 9);
write(trackingSlot, 1, 11);
output.push(
	`shrunk ${read(fixedSlot, 0)},${read(trackingSlot, 1)},${read(trackingSlot, 3)}`,
);

const detachable = new Float64Array([1.25, 2.5]);
const detachableSlot = hold(detachable);
output.push(`attached ${read(detachableSlot, 1)}`);
detachable.buffer.transfer();
write(detachableSlot, 0, 7);
output.push(`detached ${read(detachableSlot, 1)},${read(detachableSlot, 0)}`);

for (const line of output) console.log(line);

function columnOf(rows) {
	return new Uint32Array(rows);
}

function lastOf(rows, value) {
	const column = columnOf(rows);
	column[rows - 1] = value;
	return [column[rows - 1], column[rows], column.length];
}

{
	const original = globalThis.Uint32Array;
	const results = [lastOf(3, 4_294_967_295)];
	const replacements = {
		wider: Float64Array,
		narrower: Uint8Array,
		signed: Int32Array,
		plain: function (rows) {
			return { length: rows * 2, [rows]: "past the end" };
		},
	};
	for (const replacement of Object.values(replacements)) {
		globalThis.Uint32Array = replacement;
		results.push(lastOf(3, 4_294_967_295.5));
	}
	globalThis.Uint32Array = original;
	console.log("returned columns of another kind", JSON.stringify(results));
}
