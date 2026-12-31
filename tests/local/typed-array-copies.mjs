const show = (label, list) =>
	console.log(
		label,
		Array.isArray(list),
		list.length,
		list
			.map((value) => (Object.is(value, -0) ? "-0" : `${typeof value}:${value}`))
			.join(" "),
	);

const numbers = [
	0,
	1,
	-1,
	1.5,
	127,
	128,
	255,
	256,
	32768,
	65535,
	2147483647,
	4294967295,
	-0,
	NaN,
	Infinity,
];
for (const View of [
	Int8Array,
	Uint8Array,
	Uint8ClampedArray,
	Int16Array,
	Uint16Array,
	Int32Array,
	Uint32Array,
	Float32Array,
	Float64Array,
]) {
	const view = new View(numbers);
	show(`${View.name} from`, Array.from(view));
	show(`${View.name} spread`, ["first", ...view, "last"]);
	show(`${View.name} part`, Array.from(view.subarray(3, 6)));
}
show("bigint", Array.from(new BigInt64Array([1n, -2n])));
show("empty", Array.from(new Float64Array(0)));
show("empty spread", [1, ...new Int32Array(0), 2]);

const bits = new DataView(new ArrayBuffer(8));
bits.setUint32(0, 0x12345678, true);
bits.setUint32(4, 0xfff90000, true);
show("NaN bits", Array.from(new Float64Array(bits.buffer)));

const shared = new Int32Array(new SharedArrayBuffer(12));
shared.set([7, 8, 9]);
show("shared", Array.from(shared));
const resizable = new ArrayBuffer(8, { maxByteLength: 16 });
const tracking = new Uint8Array(resizable);
resizable.resize(3);
show("resized", [...tracking]);

const detached = new Uint8Array(4);
structuredClone(detached.buffer, { transfer: [detached.buffer] });
for (const copy of [() => Array.from(detached), () => [...detached]])
	try {
		copy();
		console.log("no error");
	} catch (error) {
		console.log(error.name);
	}

// A program can hand out an iterator that it has used already, and keep it.
const kept = new Int32Array([1, 2, 3, 4])[Symbol.iterator]();
kept.next();
const holder = { [Symbol.iterator]: () => kept };
show("started", Array.from(holder));
console.log(JSON.stringify(kept.next()));
show("finished", [...holder]);

const grown = Array.from(new Int32Array([5, 6]));
grown.push({ name: "after" }.name);
grown[5] = 1;
console.log(grown.length, 4 in grown, JSON.stringify(grown));
show(
	"mapped",
	Array.from(new Uint8Array([1, 2, 3]), (value, index) => value * index),
);

const own = new Uint8Array([1, 2]);
own[Symbol.iterator] = function* () {
	yield "own";
};
show("own iterator", [...own]);

let total = 0;
for (let round = 0; round < 200; round++) {
	const copy = Array.from(new Float64Array(round).fill(round));
	copy.push([round]);
	total += copy.length + copy.at(-1)[0];
}
console.log(total);
