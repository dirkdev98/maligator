// Runtime-sized inputs keep every access a real call into the Buffer accessors.
const size = 8 + process.argv.length;
const fill = (bytes) => {
	for (let index = 0; index < bytes.length; index++) bytes[index] = index + 1;
	return bytes;
};
const backing = fill(Buffer.alloc(size + 2));
const fastViews = {
	"Buffer.from(array)": () => Buffer.from([...fill(new Uint8Array(size))]),
	"Buffer.from(buffer)": () => Buffer.from(fill(Buffer.alloc(size))),
	"Buffer.from(subarray)": () => Buffer.from(backing.subarray(1, size + 1)),
	subarray: () => backing.subarray(1, size + 1),
	slice: () => backing.slice(1, size + 1),
	"Buffer.from(ArrayBuffer, offset)": () =>
		Buffer.from(new ArrayBuffer(size + 3), 3, size),
	"Buffer.alloc": () => Buffer.alloc(size),
	"Buffer.allocUnsafe": () => Buffer.allocUnsafe(size).fill(0),
};
const checkedViews = {
	SharedArrayBuffer: () => Buffer.from(new SharedArrayBuffer(size)),
	"resizable ArrayBuffer": () =>
		Buffer.from(new ArrayBuffer(size, { maxByteLength: size * 2 }), 0, size),
};

let fast = 0;
let checked = 0;
const lines = [];
function exercise(label, view, fastPath) {
	const results = [
		view.writeUInt16BE(0x1234, 1),
		view.readUInt16BE(1),
		view.writeInt32LE(-5, 3),
		view.readInt32LE(3),
		view.writeDoubleBE(1.5, 0),
		view.readDoubleBE(0),
		view.writeUInt8(0xff),
		view.readUInt8(),
	];
	if (fastPath) fast += results.length;
	else checked += results.length;
	lines.push(`${label} ${results.join(",")}`);
}
for (const [label, make] of Object.entries(fastViews)) exercise(label, make(), true);
for (const [label, make] of Object.entries(checkedViews)) exercise(label, make(), false);

const plain = Buffer.alloc(size);
lines.push(`coercing value ${plain.writeUInt16BE("4660", 1)}`);
checked += 1;
try {
	plain.writeUInt16LE(0x1234, size);
} catch (error) {
	lines.push(`offset past the end ${error.code}`);
}
checked += 1;

for (const line of lines) console.log(line);
console.log(`expected fast=${fast} checked=${checked}`);
console.log(
	`expected profiled reads=${Object.keys(fastViews).length + Object.keys(checkedViews).length}`,
);
