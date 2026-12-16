import { Buffer } from "node:buffer";

function suffixLength(view, start) {
	return view.subarray(start).length;
}

function rangeLength(view, start, end) {
	return view.subarray(start, end).length;
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);

const cases = {
	"clips negative indices"() {
		const view = new Uint16Array(8);
		console.log(suffixLength(view, -2), rangeLength(view, -5, -2));
	},
	"clips out-of-range indices and reversed ranges"() {
		const view = new Uint8Array(8);
		console.log(rangeLength(view, -30, 30), rangeLength(view, 8, 2));
	},
	"defaults undefined indices"() {
		console.log(rangeLength(new Uint8Array(8), undefined, undefined));
	},
	"throws on a detached backing buffer"() {
		const view = new Uint8Array(8);
		view.buffer.transfer();
		try {
			suffixLength(view, -2);
		} catch (error) {
			console.log(error.name);
		}
	},
	"preserves length tracking after resizing"() {
		const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
		const view = new Uint8Array(buffer);
		console.log(suffixLength(view, 2));
		buffer.resize(12);
		console.log(suffixLength(view, 2));
	},
	"calls a replacement length getter"() {
		Object.defineProperty(typedArrayPrototype, "length", {
			get() {
				return this.byteLength + 10;
			},
		});
		console.log(suffixLength(new Uint8Array(8), -2));
	},
	"calls the resolved subarray with the original receiver and arguments"() {
		const view = new Uint8Array(8);
		typedArrayPrototype.subarray = function (start) {
			console.log(this === view, arguments.length, start);
			return { length: 42 };
		};
		console.log(suffixLength(view, 1));
	},
	"uses the receiver's custom species"() {
		const view = new Uint8Array(8);
		view.constructor = {
			[Symbol.species]: class extends Uint8Array {
				constructor(buffer, offset, length) {
					super(buffer, offset, length);
					console.log("species", offset, length);
				}

				get length() {
					return 42;
				}
			},
		};
		console.log(rangeLength(view, 2, 5));
	},
	"coerces start before end and reads length after both"() {
		const view = new Uint8Array(8);
		const start = {
			valueOf() {
				console.log("start");
				return 2;
			},
		};
		const end = {
			valueOf() {
				console.log("end");
				Object.defineProperty(typedArrayPrototype, "length", { value: 42 });
				return 5;
			},
		};
		console.log(rangeLength(view, start, end));
	},
	"uses Buffer subarray semantics"() {
		const buffer = Buffer.alloc(8);
		Object.defineProperty(buffer, "constructor", {
			get() {
				throw new Error("Buffer subarray does not use species");
			},
		});
		console.log(suffixLength(buffer, 3));
	},
};

const scenario = process.env.MAL_VIEW_EXTENT_CASE;
if (scenario === "list") console.log(Object.keys(cases).join("\n"));
else cases[scenario]();
