import { Buffer } from "node:buffer";

const backing = Buffer.alloc(5);
backing.set([0, 0x80, 0x12, 0x34, 0x56]);
const bytes = backing.subarray(1);
const original = Buffer.prototype.readInt32BE;

function replaceReader() {
	Buffer.prototype.readInt32BE = Buffer.prototype.readUInt32LE;
	return 0;
}

try {
	console.log(bytes.readInt32BE(replaceReader()));
	console.log(bytes.readInt32BE(0));
	Buffer.prototype.readInt32BE = () => "replacement";
	console.log(bytes.readInt32BE(0));
} finally {
	Buffer.prototype.readInt32BE = original;
}
