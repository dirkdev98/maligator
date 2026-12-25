import buffer from "node:buffer";

const hex = (value) =>
	Buffer.isBuffer(value)
		? `<${value.toString("hex")}>`
		: JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
const show = (label, run) => {
	try {
		console.log(label, hex(run()));
	} catch (error) {
		console.log(label, error.name, error.code, error.message);
	}
};

const data = Buffer.from([0x01, 0xfe, 0x80, 0x7f, 0x00, 0xff, 0x12, 0x34, 0x56, 0x78]);
for (const name of [
	"readUInt8",
	"readInt8",
	"readUInt16LE",
	"readUInt16BE",
	"readInt16LE",
	"readInt16BE",
	"readUInt32LE",
	"readUInt32BE",
	"readInt32LE",
	"readInt32BE",
	"readFloatLE",
	"readFloatBE",
	"readDoubleLE",
	"readDoubleBE",
	"readBigUInt64LE",
	"readBigUInt64BE",
	"readBigInt64LE",
	"readBigInt64BE",
]) {
	show(name, () => [data[name](), data[name](2)]);
}
for (const width of [1, 2, 3, 4, 5, 6]) {
	show(`readUIntLE/BE/IntLE/BE ${width}`, () => [
		data.readUIntLE(1, width),
		data.readUIntBE(1, width),
		data.readIntLE(1, width),
		data.readIntBE(1, width),
	]);
}
show("aliases are the same functions", () => [
	Buffer.prototype.readUint8 === Buffer.prototype.readUInt8,
	Buffer.prototype.writeBigUint64LE === Buffer.prototype.writeBigUInt64LE,
]);

const unsigned = Buffer.from([0xff, 0xff, 0xff, 0xff]);
function unsignedRead(offset) {
	const value = unsigned.readUInt32LE(offset);
	return [value, value < 0, value > 0x7fff_ffff];
}
show("unsigned read stays wider than signed int32", () => unsignedRead(0));
show("unsigned read still checks its offset", () => unsignedRead(1));

const out = Buffer.alloc(16);
show("writes return the next offset", () => [
	out.writeUInt8(255),
	out.writeInt8(-2, 1),
	out.writeUInt16LE(0xbeef, 2),
	out.writeInt16BE(-300, 4),
	out.writeUInt32BE(0xdeadbeef, 6),
	out.writeInt32LE(-5, 10),
]);
show("written bytes", () => out);
show("float and double", () => [
	out.writeFloatBE(1.5, 0),
	out.writeDoubleLE(-0.1, 4),
	out.readFloatBE(0),
	out.readDoubleLE(4),
]);
show("bigint", () => [
	out.writeBigInt64BE(-2n, 0),
	out.writeBigUInt64LE(2n ** 64n - 1n, 8),
	out.readBigInt64BE(0),
	out.readBigUInt64LE(8),
]);
for (const width of [1, 3, 5, 6]) {
	show(`writeUIntLE/IntBE ${width}`, () => [
		out.fill(0).writeUIntLE(2 ** (8 * width) - 2, 0, width),
		out.writeIntBE(-(2 ** (8 * width - 1)), 8, width),
		out,
	]);
}
show("writes truncate fractions", () => [
	out.fill(0).writeUInt16LE(513.9),
	out.readUInt16LE(0),
	out.writeInt32BE(-1.5),
	out.readInt32BE(0),
]);

function fieldRoundTrip(view) {
	const result = [];
	for (const [write, read, value, width] of [
		["writeUInt8", "readUInt8", 0xa5, 1],
		["writeInt8", "readInt8", -0x5b, 1],
		["writeUInt16BE", "readUInt16BE", 0x1234, 2],
		["writeUInt16LE", "readUInt16LE", 0xfedc, 2],
		["writeInt16BE", "readInt16BE", -0x1234, 2],
		["writeInt16LE", "readInt16LE", 0x7fff, 2],
		["writeUInt32BE", "readUInt32BE", 0xdeadbeef, 4],
		["writeUInt32LE", "readUInt32LE", 0x01020304, 4],
		["writeInt32BE", "readInt32BE", -0x80000000, 4],
		["writeInt32LE", "readInt32LE", 0x7fffffff, 4],
		["writeFloatBE", "readFloatBE", -2.5, 4],
		["writeFloatLE", "readFloatLE", 0.1, 4],
		["writeDoubleBE", "readDoubleBE", -0, 8],
		["writeDoubleLE", "readDoubleLE", Math.PI, 8],
	]) {
		const at = view.length > width ? 1 : 0;
		try {
			result.push(view[write](value, at), view[read](at));
		} catch (error) {
			result.push(error.code);
		}
	}
	const bytes = [];
	for (let index = 0; index < view.length; index++) bytes.push(view[index]);
	return [...result, bytes];
}
const sharedBytes = new Uint8Array(new SharedArrayBuffer(12));
const growable = new ArrayBuffer(12, { maxByteLength: 24 });
const shrinking = new ArrayBuffer(12, { maxByteLength: 24 });
const shrunkView = Buffer.from(shrinking, 2, 8);
shrinking.resize(6);
const detaching = new ArrayBuffer(12);
const detachedView = Buffer.from(detaching, 0, 8);
detaching.transfer();
for (const [label, view] of [
	["shrunk", shrunkView],
	["detached", detachedView],
]) {
	show(`toJSON on a ${label} view`, () => view.toJSON());
	show(`toString on a ${label} view`, () => view.toString());
	show(`equals on a ${label} view`, () => [
		view.equals(Buffer.alloc(0)),
		view.equals(Buffer.of(1)),
	]);
	show(`compare on a ${label} view`, () => [
		view.compare(Buffer.alloc(0)),
		view.compare(Buffer.of(1)),
	]);
	show(`indexOf on a ${label} view`, () => [view.indexOf(1), view.indexOf("")]);
	show(`iteration on a ${label} view`, () => {
		try {
			return [...view];
		} catch (error) {
			return error.name;
		}
	});
}
show("search offset coercion can shrink the backing buffer", () => {
	const backing = new ArrayBuffer(12, { maxByteLength: 24 });
	const view = Buffer.from(backing, 2, 8);
	let calls = 0;
	const found = view.indexOf("", {
		valueOf() {
			if (++calls === 2) backing.resize(4);
			return 5;
		},
	});
	return [found, calls];
});
for (const [label, make] of [
	["Buffer.from(array)", () => Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])],
	["Buffer.from(buffer)", () => Buffer.from(Buffer.from([9, 8, 7, 6, 5, 4, 3, 2, 1]))],
	[
		"Buffer.from(subarray)",
		() => Buffer.from(Buffer.from([33, 1, 2, 3, 4, 5, 6, 7, 8, 44]).subarray(1, 9)),
	],
	["subarray", () => Buffer.from([33, 1, 2, 3, 4, 5, 6, 7, 8, 44]).subarray(1, 9)],
	["slice", () => Buffer.alloc(12, 7).slice(2, 11)],
	["ArrayBuffer with offset", () => Buffer.from(new ArrayBuffer(16), 3, 9)],
	["alloc", () => Buffer.alloc(9)],
	["allocUnsafe", () => Buffer.allocUnsafe(9).fill(0)],
	["SharedArrayBuffer", () => Buffer.from(sharedBytes.buffer, 1, 9)],
	["resizable ArrayBuffer", () => Buffer.from(growable, 2, 9)],
	["length-tracking view", () => Buffer.from(growable)],
	["shrunk view", () => shrunkView],
	["detached view", () => detachedView],
	["short view", () => Buffer.alloc(3)],
]) {
	show(`fixed-width fields round-trip through ${label}`, () => fieldRoundTrip(make()));
}
const edges = Buffer.alloc(6);
show("fixed-width write values at the edges", () => [
	edges.writeUInt16BE(NaN, 0),
	edges.writeUInt32LE(2 ** 32 - 1, 2),
	edges.writeInt16LE(-0, 4),
	edges.writeUInt8(254.75, 5),
	edges,
]);
show("fixed-width offsets at the edges", () => [
	edges.writeUInt16LE(0xabcd, -0),
	edges.writeUInt16LE(0x1357, 4),
	edges.readUInt16LE(4.0),
	edges.readInt32BE(undefined),
	edges,
]);
show("fixed-width offset past the end", () => edges.writeUInt16BE(1, 5));
show("fixed-width negative offset", () => edges.readUInt16BE(-1));
show("fixed-width value just above the range", () => edges.writeUInt16BE(65536, 0));
show("fixed-width value just below the range", () => edges.writeInt8(-129, 0));
show("fixed-width object value coerces before the offset check", () => {
	const order = [];
	try {
		edges.writeUInt16BE({ valueOf: () => (order.push("value"), 1) }, 9);
	} catch (error) {
		order.push(error.code);
	}
	return order;
});
show("fixed-width methods accept a plain Uint8Array receiver", () => {
	const bytes = new Uint8Array(4);
	return [
		Buffer.prototype.writeUInt16BE.call(bytes, 0x0102, 1),
		Buffer.prototype.readUInt16LE.call(bytes, 1),
		[...bytes],
	];
});

const small = Buffer.alloc(4);
show("offset type", () => small.readUInt8("1"));
show("offset fraction", () => small.readUInt16LE(1.5));
show("offset range", () => small.readUInt32LE(1));
show("too small", () => Buffer.alloc(2).readUInt32BE());
show("value range", () => small.writeInt16LE(40000));
show("wide value range", () => small.writeUIntBE(2 ** 41, 0, 5));
show("bigint range", () => Buffer.alloc(8).writeBigInt64LE(2n ** 63n));
show("bigint mixing", () => Buffer.alloc(8).writeBigInt64LE(1));
show("byteLength range", () => small.readIntLE(0, 7));
show("missing variable offset", () => small.readUIntBE(undefined, 2));

const text = Buffer.from("this is a buffer is");
show("indexOf", () => [
	text.indexOf("is"),
	text.indexOf("is", 3),
	text.indexOf("is", -5),
	text.indexOf(105),
	text.indexOf(105 + 256),
	text.indexOf(Buffer.from("buf")),
	text.indexOf("6973", "hex"),
	text.indexOf(""),
	text.indexOf("", 100),
]);
show("lastIndexOf", () => [
	text.lastIndexOf("is"),
	text.lastIndexOf("is", 10),
	text.lastIndexOf("is", -5),
	text.lastIndexOf(105, 100),
	text.lastIndexOf(105, -100),
	text.lastIndexOf(""),
	text.lastIndexOf("", 3),
	text.lastIndexOf("is", null),
]);
show("includes", () => [
	text.includes("buffer"),
	text.includes("zz"),
	text.includes("is", 18),
]);
const wide = Buffer.from("abcabcab", "ucs2");
show("ucs2 search", () => [
	wide.indexOf("b", "ucs2"),
	wide.indexOf("b", 4, "ucs2"),
	wide.lastIndexOf("b", undefined, "ucs2"),
	wide.lastIndexOf("ca", 9, "ucs2"),
]);
show("search type", () => text.indexOf({}));
show("search encoding", () => text.indexOf("a", 0, "bogus"));

show("fill", () =>
	[
		Buffer.alloc(5).fill("ab", 1),
		Buffer.alloc(6).fill("Ȣaa"),
		Buffer.alloc(4).fill("abcd", "base64"),
		Buffer.alloc(3).fill(257),
		Buffer.alloc(3).fill(true),
		Buffer.alloc(4).fill(Buffer.from([1, 2, 3])),
		Buffer.from("abc").fill(""),
	].map(String),
);
show("fill hex bytes", () => Buffer.alloc(4).fill("0102", "hex"));
show("fill invalid", () => Buffer.alloc(4).fill("zz", "hex"));
show("fill empty view", () => Buffer.alloc(4).fill(Buffer.alloc(0)));
show("fill end range", () => Buffer.alloc(4).fill("a", 1, 10));
show("fill offset past end", () => Buffer.alloc(4).fill("a", 5));
show("fill encoding", () => Buffer.alloc(4).fill("a", "bogus"));

show("alloc repeats the visible Buffer pattern", () =>
	Buffer.alloc(5, Buffer.from([99, 1, 2, 99]).subarray(1, 3), "ignored").toString("hex"),
);
show("alloc repeats a Uint8Array pattern", () =>
	Buffer.alloc(5, Uint8Array.of(3, 4)).toString("hex"),
);
show("alloc rejects an empty pattern for a nonempty buffer", () =>
	Buffer.alloc(4, Buffer.alloc(0)),
);
show(
	"alloc accepts an empty pattern for a zero-length buffer",
	() => Buffer.alloc(0, Buffer.alloc(0)).length,
);

show("swap", () =>
	[
		Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).swap16(),
		Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).swap32(),
		Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).swap64(),
	].map((b) => b.toString("hex")),
);
show("swap size", () => Buffer.alloc(3).swap32());
show("toJSON", () => Buffer.from([1, 2, 3]).toJSON());
show("JSON.stringify", () => JSON.stringify({ b: Buffer.from("hi") }));
const accented = Buffer.from("héllo");
show("slices", () => [
	accented.utf8Slice(),
	accented.latin1Slice(1, 3),
	accented.hexSlice(),
	accented.base64Slice(),
	accented.base64urlSlice(0, 4),
	accented.asciiSlice(),
	accented.utf8Slice(2),
	accented.utf8Slice(5),
]);
const target = Buffer.alloc(8);
show("encoded writes", () => [
	target.utf8Write("héllo"),
	target.hexWrite("abcd", 6),
	target.latin1Write("xyz", 1, 2),
	target.ucs2Write("hi", 3),
	target.base64Write("aGk=", 0),
	target.asciiWrite("é", 7),
	target,
]);
show("encoded write type", () => target.utf8Write(1));
show("encoded write offset", () => target.utf8Write("a", 9));
show("Uint8Array receivers", () => [
	Buffer.prototype.readUInt16BE.call(new Uint8Array([1, 2]), 0),
	Buffer.prototype.toString.call(new Uint8Array([104, 105])),
]);
show("parent and offset", () => {
	const view = Buffer.alloc(6).subarray(2);
	return [
		view.parent === view.buffer,
		view.offset,
		Object.getOwnPropertyDescriptor(Buffer.prototype, "offset").enumerable,
	];
});
show("inspect", () => [
	Buffer.from("hi").inspect(),
	Buffer.alloc(52).inspect(),
	Buffer.alloc(0).inspect(),
	Buffer.prototype[Symbol.for("nodejs.util.inspect.custom")] === Buffer.prototype.inspect,
]);
show("Buffer.of", () => Buffer.of(1, 2, 300));
show("allocUnsafeSlow", () => [Buffer.allocUnsafeSlow(3).length, Buffer.poolSize]);
show("alloc size type", () => Buffer.alloc("2"));
show(
	"toLocaleString",
	() => Buffer.prototype.toLocaleString === Buffer.prototype.toString,
);
show("module exports", () => [
	buffer.INSPECT_MAX_BYTES,
	typeof buffer.kMaxLength,
	typeof buffer.kStringMaxLength,
	typeof buffer.constants.MAX_LENGTH,
	buffer.atob("aGk="),
	buffer.btoa("hi"),
	typeof buffer.Blob,
]);

const {
	File: BufferFile,
	Blob: BufferBlob,
	atob: bufferAtob,
	INSPECT_MAX_BYTES,
} = buffer;
const file = new File(["ab", "c"], "x.txt", { type: "text/plain", lastModified: 5 });
const fileText = await file.text();
show("File", () => [
	file.name,
	file.size,
	file.type,
	file.lastModified,
	file instanceof Blob,
	String(file),
	BufferFile === File,
	BufferBlob === Blob,
]);
show("File text", () => [
	fileText,
	Object.getPrototypeOf(File) === Blob,
	File.length,
	new File([], 7).name,
]);
show("File missing args", () => new File(["a"]));
show("named exports", () => [typeof bufferAtob, INSPECT_MAX_BYTES]);

const convertible = {
	"JSON form": { type: "Buffer", data: [1, 2, 300] },
	"JSON form without an array": { type: "Buffer", data: "ab" },
	"another type": { type: "Bytes", data: [1] },
	"array-like": { length: 2, 0: 7, 1: 8 },
	"array-like with a text length": { length: "2", 0: 7, 1: 8 },
	valueOf: { valueOf: () => "text" },
	"valueOf before length": { length: 1, 0: 9, valueOf: () => [5] },
	"valueOf itself": {
		valueOf() {
			return this;
		},
	},
	"Symbol.toPrimitive": { [Symbol.toPrimitive]: (hint) => hint },
	"numeric Symbol.toPrimitive": { [Symbol.toPrimitive]: () => 5 },
	"String object": new String("boxed"),
	"Number object": new Number(5),
	"empty object": {},
	function: () => {},
};
for (const [label, value] of Object.entries(convertible))
	show(`from ${label}`, () => Buffer.from(value));
show("from a Date", () => {
	const date = new Date(0);
	return Buffer.from(date).toString() === String(date);
});
for (const [label, list] of Object.entries({
	object: {},
	"array-like": { length: 1, 0: data },
	string: "ab",
	"array with a number": [data, 5],
	"array with another view": [new Uint16Array(1)],
	"proxy of an array": new Proxy([data, new Uint8Array([3])], {}),
}))
	show(`concat ${label}`, () => Buffer.concat(list));
for (const [label, list, length] of [
	["an empty list", [], 5],
	["an empty list with a bad length", [], "x"],
	["an empty proxy", new Proxy([], {}), 5],
	["empty chunks", [Buffer.alloc(0)], 3],
	["a hole", [, data], 2],
	["a hole past the length", [data, ,], 1],
	["a nested list", [[data]], 5],
	["a nested empty list past the length", [data, []], 1],
	["a number for a length of zero", [5], 0],
])
	show(`concat ${label} to a length`, () => Buffer.concat(list, length));
for (const length of [-1, 1.5, "3", NaN, null, 2 ** 53])
	show(`concat to a length of ${length}`, () => Buffer.concat([data], length));

show("Buffer method lookup observes prototype replacement and instance shadowing", () => {
	const bytes = Buffer.from([17]);
	const original = Buffer.prototype.readUInt8;
	const results = [];
	const changes = [
		() => {
			Buffer.prototype.readUInt8 = () => 21;
		},
		() => {
			bytes.readUInt8 = () => 42;
		},
		() => {
			delete bytes.readUInt8;
		},
		() => {
			Buffer.prototype.readUInt8 = original;
		},
	];
	try {
		for (let i = 0; i <= changes.length; i++) {
			results.push(bytes.readUInt8());
			if (i < changes.length) changes[i]();
		}
		return results;
	} finally {
		Buffer.prototype.readUInt8 = original;
	}
});
