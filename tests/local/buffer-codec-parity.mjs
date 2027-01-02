import { Buffer, isUtf8 } from "node:buffer";
import { StringDecoder } from "node:string_decoder";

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
			// Bytes between the reported count and the limit are scratch: Node's x86 SIMD
			// decoder leaves zeros there on early stops, while its arm64 decoder does not.
			base64.push([
				written,
				destination.subarray(0, 2 + written).toString("hex"),
				destination.subarray(2 + limit).toString("hex"),
			]);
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

const utf8Field = Buffer.from([
	0x61, 0, 0x62, 0xc3, 0xa9, 0x63, 0xff, 0x64, 0x65, 0x66, 0x67,
]);
const asciiField = Buffer.from(".a\0bcdefghijklmnopq").subarray(1);
const decoded = [];
for (const encoding of [undefined, "utf8", "utf-8", "UTF-8"]) {
	for (const [start, end] of [
		[-2, 3],
		[1, 8],
		[3, 4],
		[3, 5],
		[5, 17],
		[8, 40],
		[9, 8],
	]) {
		decoded.push(utf8Field.toString(encoding, start, end));
	}
	for (const length of [1, 4, 8, 9, 16, 17]) {
		decoded.push(asciiField.toString(encoding, -2, length));
	}
}

const typed = [];
for (const alphabet of ["base64", "base64url"]) {
	for (const tail of ["", "AA", "AR==", "AA = =", "A=", "ŁA==", "-_8=", "+/8="]) {
		const encoded = Buffer.from("YQAB".repeat(48) + tail, "utf16le").toString("utf16le");
		for (const lastChunkHandling of ["loose", "strict", "stop-before-partial"]) {
			try {
				typed.push(
					Uint8Array.fromBase64(encoded, { alphabet, lastChunkHandling }).toHex(),
				);
			} catch (error) {
				typed.push(error.name);
			}
		}
	}
}

// Around the lengths of encoded text that the runtime stores in different ways.
const encoded = [];
const bytes = Buffer.from(Uint8Array.from({ length: 757 }, (_, i) => (i * 97) & 255));
for (const length of [179, 180, 181, 299, 300, 755, 756, 757]) {
	const input = bytes.subarray(0, length);
	for (const alphabet of ["base64", "base64url"]) {
		const text = input.toBase64({ alphabet, omitPadding: alphabet === "base64url" });
		encoded.push([
			input.toString(alphabet),
			text,
			Uint8Array.fromBase64(text, { alphabet }).toHex(),
			text.slice(16, 43),
		]);
	}
}

const streamed = [];
const data = Buffer.alloc(521, Buffer.from([251, 255, 1, 39, 82]));
for (const encoding of ["base64", "base64url"]) {
	for (const offset of [1, 2, 128, 129, 130]) {
		const decoder = new StringDecoder(encoding);
		streamed.push([
			decoder.write(data.subarray(0, offset)),
			decoder.write(data.subarray(offset, offset + 257)),
			decoder.end(data.subarray(offset + 257)),
		]);
	}
}

const everyByte = Buffer.from(Array.from({ length: 256 }, (_, at) => (at * 167) & 0xff));
const hex = [];
for (const length of [...Array(70).keys(), 255])
	hex.push([
		everyByte.toString("hex", 1, 1 + length),
		new Uint8Array(everyByte.subarray(0, length)).toHex(),
	]);

/** Characters that take one to four bytes, and surrogates that are alone. */
const characters = {
	latin: ["\u0080", "\u00e9", "\u00c3", "\u00ff"],
	two: ["\u0100", "\u0159", "\u0416", "\u07ff", "\u00e9"],
	three: ["\u0800", "\u2019", "\u4eba", "\ud7ff", "\ue000", "\uffff", "\u0159"],
	any: ["\u{1f600}", "\u{10ffff}", "\u{10000}", "\ud800", "\udfff", "\u2019", "\u0159"],
};
/** Text of which one character in `every` comes from `others`, at places that differ with the length. */
const mixedText = (length, every, others) =>
	Array.from({ length }, (_, at) =>
		(at * 7 + length) % every === 0
			? others[(at * 5 + length) % others.length]
			: String.fromCharCode(0x61 + (at % 26)),
	).join("");
const mixed = [];
for (const others of Object.values(characters)) {
	for (const every of [1, 2, 5, 40]) {
		for (let length = 0; length < 70; length++) {
			const text = mixedText(length, every, others);
			const bytes = Buffer.from(text);
			const destination = Buffer.alloc(length + 48, 92);
			const written = destination.write(text, 3, length + 1);
			mixed.push([
				bytes.toString("latin1"),
				bytes.toString(),
				written,
				destination.toString("latin1"),
			]);
		}
	}
}
const broken = [];
for (const others of Object.values(characters)) {
	for (const wrong of [0x80, 0xa0, 0xc1, 0xc2, 0xe0, 0xe2, 0xed, 0xf0, 0xf4, 0xff]) {
		for (let at = 0; at < 50; at++) {
			const bytes = Buffer.from(mixedText(40, 3, others));
			bytes[at] = wrong;
			broken.push(bytes.toString());
		}
	}
}

console.log(
	JSON.stringify({
		base64,
		utf8,
		decoded,
		typed,
		encoded,
		streamed,
		hex,
		mixed,
		broken,
	}),
);
