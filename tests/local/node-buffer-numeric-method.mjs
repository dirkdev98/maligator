import { Buffer } from "node:buffer";

class Reader {
	constructor() {
		const backing = Buffer.alloc(5);
		backing.set([0, 0x80, 0x12, 0x34, 0x56]);
		this.bytes = backing.subarray(1);
	}

	number(offset) {
		return this.bytes.readInt32BE(offset());
	}

	text(start) {
		return this.bytes.toString("utf8", start(), 4);
	}
}

const reader = new Reader();
const zero = () => 0;
const originalNumber = Buffer.prototype.readInt32BE;
const originalText = Buffer.prototype.toString;

for (let i = 0; i < 10; i++) {
	reader.number(zero);
	reader.text(zero);
}

try {
	console.log(
		reader.number(() => {
			Buffer.prototype.readInt32BE = Buffer.prototype.readUInt32LE;
			return 0;
		}),
	);
	console.log(reader.number(zero));
	Buffer.prototype.readInt32BE = () => "replacement";
	console.log(reader.number(zero));
	console.log(
		JSON.stringify(
			reader.text(() => {
				Buffer.prototype.toString = () => "replacement text";
				return 0;
			}),
		),
	);
	console.log(reader.text(zero));
} finally {
	Buffer.prototype.readInt32BE = originalNumber;
	Buffer.prototype.toString = originalText;
}
