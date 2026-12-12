import { Buffer, isUtf8 } from "node:buffer";

const base64 = [];
const utf8 = [];
const base = "+/8A".repeat(48);
for (const middle of ["", " \t_-!?", "=", "A=", "ŁŁĽ", "\ud841\udc41"]) {
	for (const suffix of ["", "A", "AQ", "AQI"]) {
		const encoded = Buffer.from(base + middle + base + suffix, "utf16le").toString(
			"utf16le",
		);
		for (const limit of [1, 145, 146, 300]) {
			const destination = Buffer.alloc(limit + 4, 92);
			const written = destination.write(encoded, 2, limit, "base64");
			base64.push([written, destination.toString("hex")]);
		}
		base64.push(Buffer.from(encoded, "base64url").toString("hex"));
	}
}

for (const offset of [15, 63, 127, 191]) {
	for (const bytes of [
		[0xf0, 0x9f, 0x99, 0x82],
		[0xf0, 0x9f],
		[0xed, 0xa0, 0x80],
		[0xc0, 0x80],
		[0x80],
	]) {
		for (const tail of [0, 192]) {
			utf8.push(
				isUtf8(
					Buffer.concat([
						Buffer.alloc(offset, 97),
						Buffer.from(bytes),
						Buffer.alloc(tail, 97),
					]),
				),
			);
		}
	}
}

console.log(JSON.stringify({ base64, utf8 }));
