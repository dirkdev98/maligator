const buffer = new ArrayBuffer(16);
new Uint8Array(buffer).set([0xbf, 0xf0, 0, 0, 0, 0, 0, 0x80]);

console.log(
	"Int8",
	new DataView(buffer).getInt8(0, true),
	new DataView(buffer).getInt8(0, false),
);
console.log(
	"Uint8",
	new DataView(buffer).getUint8(0, true),
	new DataView(buffer).getUint8(0, false),
);
console.log(
	"Int16",
	new DataView(buffer).getInt16(0, true),
	new DataView(buffer).getInt16(0, false),
);
console.log(
	"Uint16",
	new DataView(buffer).getUint16(0, true),
	new DataView(buffer).getUint16(0, false),
);
console.log(
	"Int32",
	new DataView(buffer).getInt32(0, true),
	new DataView(buffer).getInt32(0, false),
);
console.log(
	"Uint32",
	new DataView(buffer).getUint32(0, true),
	new DataView(buffer).getUint32(0, false),
);
console.log(
	"Float32",
	new DataView(buffer).getFloat32(0, true),
	new DataView(buffer).getFloat32(0, false),
);
console.log(
	"Float64",
	new DataView(buffer).getFloat64(0, true),
	new DataView(buffer).getFloat64(0, false),
);

function observeError(label, action) {
	try {
		console.log(label, "returned", action());
	} catch (error) {
		console.log(label, error.name);
	}
}

const detachDuringRead = new ArrayBuffer(8);
let coercions = 0;
const offset = {
	valueOf() {
		coercions++;
		detachDuringRead.transfer();
		return 0;
	},
};
observeError("detached-during-read", () =>
	new DataView(detachDuringRead).getUint32(offset, true),
);
console.log("coercions", coercions);
observeError("negative-offset", () => new DataView(buffer).getUint32(-1, true));
observeError("out-of-range", () => new DataView(buffer).getUint32(14, true));

const detached = new ArrayBuffer(8);
detached.transfer();
let offsetEvaluated = false;
function evaluateOffset() {
	offsetEvaluated = true;
	return 0;
}
observeError("detached-at-construction", () =>
	new DataView(detached).getUint32(evaluateOffset(), true),
);
console.log("offset-evaluated", offsetEvaluated);
observeError("invalid-buffer", () => new DataView(42).getUint32(0, true));

const resizable = new ArrayBuffer(8, { maxByteLength: 16 });
new Uint8Array(resizable)[7] = 77;
console.log("resizable", new DataView(resizable).getUint8(7));

const shrunk = new ArrayBuffer(16, { maxByteLength: 16 });
const outside = new DataView(shrunk, 8, 4);
shrunk.resize(10);
observeError("length-out-of-bounds", () => outside.byteLength);
observeError("offset-out-of-bounds", () => outside.byteOffset);
shrunk.resize(12);
console.log("back-in-bounds", outside.byteLength, outside.byteOffset);

const changedDuringArgument = new ArrayBuffer(4);
const originalUint8 = DataView.prototype.getUint8;
function changeMethod() {
	DataView.prototype.getUint8 = () => 99;
	return 0;
}
console.log(
	"lookup-before-argument",
	new DataView(changedDuringArgument).getUint8(changeMethod()),
);
DataView.prototype.getUint8 = originalUint8;

const original = DataView.prototype.getUint32;
DataView.prototype.getUint32 = function (offset, littleEndian) {
	return original.call(this, offset, littleEndian) + 1;
};
console.log("patched-method", new DataView(buffer).getUint32(0, true));
