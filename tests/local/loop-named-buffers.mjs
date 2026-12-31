// What `alloc` and `from` with an encoding give is guessed by their names alone.
import { Buffer } from "node:buffer";

const makers = {
	bytes: {
		alloc: (length) => Buffer.alloc(length),
		from: (text, encoding) => Buffer.from(text, encoding),
	},
	arrays: {
		alloc: (length) => Array.from({ length }, () => 0),
		from: (text, _encoding) => Array.from(text, (unit) => unit.charCodeAt(0) * 3),
	},
	holes: {
		alloc: (length) => new Array(length),
		from: (text, _encoding) => {
			const units = [];
			for (let index = 0; index < text.length; index += 2) units[index] = index;
			return units;
		},
	},
	wide: {
		alloc: (length) => new Uint16Array(length),
		from: (text, _encoding) => Float64Array.from(text, (unit) => unit.charCodeAt(0) / 4),
	},
	objects: {
		alloc: (length) => ({ length }),
		from: (text, _encoding) => ({ length: text.length, 0: -1, 1: "one", 2: 2 ** 40 }),
	},
	texts: {
		alloc: (length) => new Uint8Array(length),
		from: (text, _encoding) => text,
	},
};

class Codec {
	constructor(maker, text) {
		this.maker = maker;
		this.table = maker.from(text, "latin1");
	}

	encode(text) {
		const out = this.maker.alloc(text.length);
		for (let index = 0; index < text.length; index++)
			out[index] = this.table[text.charCodeAt(index) - 97];
		return out;
	}

	/** Packs two results into each place, which a loop over bytes does. */
	spread(length) {
		const source = this.table;
		const out = this.maker.alloc(length * 2);
		for (let index = 0; index < length; index++) {
			out[index * 2] = source[index];
			out[index * 2 + 1] = source[index] * 2;
		}
		return out;
	}
}

const show = (values) =>
	Object.keys(values)
		.map((key) => `${key}:${String(values[key])}`)
		.join(" ");

for (const [name, maker] of Object.entries(makers)) {
	const codec = new Codec(maker, "abcdefgh\u00ff\u0100");
	for (let round = 0; round < 3; round++) {
		console.log(name, show(codec.encode("hgfedcbaz")));
		console.log(name, show(codec.spread(6)));
	}
}

// One table changes its kind while another of the same code keeps it.
const codec = new Codec(makers.bytes, "zyx");
console.log(show(codec.encode("abcabc")));
codec.table = [1.5, "two", undefined];
console.log(show(codec.encode("abcabc")));
codec.maker = makers.arrays;
console.log(show(codec.encode("abcabc")));

const frozen = new Codec(
	{ ...makers.arrays, alloc: (length) => Object.freeze(makers.arrays.alloc(length)) },
	"abc",
);
try {
	frozen.encode("abc");
} catch (error) {
	console.log(error instanceof TypeError);
}
