import { Buffer } from "node:buffer";

function suffixLength(view, start) {
	return view.subarray(start).length;
}

function rangeLength(view, start, end) {
	return view.subarray(start, end).length;
}

function rangeByteLength(view, start, end) {
	return view.subarray(start, end).byteLength;
}

function rangeExtents(view, start, end) {
	const part = view.subarray(start, end);
	const length = part.length;
	const byteLength = part.byteLength;
	return [length, byteLength];
}

function rangeExtentsBytesFirst(view, start, end) {
	const part = view.subarray(start, end);
	const byteLength = part.byteLength;
	const length = part.length;
	return [byteLength, length];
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
	"converts the clipped range to bytes by element kind"() {
		for (const View of [Uint8Array, Uint16Array, Float32Array, BigUint64Array]) {
			const view = new View(8);
			console.log(
				rangeByteLength(view, 2, 20),
				rangeByteLength(view, -5, -2),
				rangeByteLength(view, 5, 2),
				rangeByteLength(view, undefined, undefined),
			);
		}
	},
	"reads both extents of the same clipped range in either order"() {
		for (const View of [Uint8Array, Uint16Array, Float32Array, BigUint64Array]) {
			const view = new View(8);
			console.log(
				...rangeExtents(view, 2, 20),
				...rangeExtents(view, -5, -2),
				...rangeExtents(view, 5, 2),
				...rangeExtents(view, undefined, undefined),
				...rangeExtentsBytesFirst(view, 2, 5),
			);
		}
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
		console.log(suffixLength(buffer, 3), ...rangeExtents(buffer, -4, -1));
	},
	"throws when a byte range's buffer is detached by a bound"() {
		const view = new Uint16Array(8);
		function detach() {
			console.log("detach");
			view.buffer.transfer();
			return 1;
		}
		try {
			console.log(view.subarray(detach(), 5).byteLength);
		} catch (error) {
			console.log(error.name);
		}
	},
	"throws before reading either extent when a bound detaches the buffer"() {
		const view = new Uint16Array(8);
		function detach() {
			console.log("detach");
			view.buffer.transfer();
			return 1;
		}
		try {
			console.log(rangeExtents(view, detach(), 5));
		} catch (error) {
			console.log(error.name);
		}
	},
	"uses the resized extents of a length-tracking view"() {
		const buffer = new ArrayBuffer(9, { maxByteLength: 20 });
		const view = new Uint16Array(buffer, 2);
		for (const size of [9, 13, 2]) {
			buffer.resize(size);
			console.log(
				rangeByteLength(view, 1, undefined),
				...rangeExtents(view, 1, undefined),
				...rangeExtents(view, -3, 4),
			);
		}
	},
	"uses the current bounds of a fixed view over a resizable buffer"() {
		const buffer = new ArrayBuffer(16, { maxByteLength: 20 });
		const view = new Uint16Array(buffer, 2, 4);
		for (const size of [16, 9, 10]) {
			buffer.resize(size);
			console.log(rangeByteLength(view, 0, 3), ...rangeExtents(view, 0, 3));
		}
	},
	"throws when a resizable buffer shrinks below the view offset"() {
		const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
		const view = new Uint16Array(buffer, 4);
		buffer.resize(3);
		try {
			console.log(...rangeExtents(view, 0, undefined));
		} catch (error) {
			console.log(error.name);
		}
	},
	"reads fixed and growable shared buffer extents"() {
		const fixed = new Uint16Array(new SharedArrayBuffer(12));
		const buffer = new SharedArrayBuffer(8, { maxByteLength: 20 });
		const tracking = new Uint16Array(buffer);
		console.log(...rangeExtents(fixed, 1, 9), ...rangeExtents(tracking, 2, undefined));
		buffer.grow(12);
		console.log(...rangeExtents(tracking, 2, undefined));
	},
	"reads the result through a replacement byteLength getter"() {
		Object.defineProperty(Uint16Array.prototype, "byteLength", {
			get() {
				console.log("getter", this.byteOffset, this.length);
				return 42;
			},
		});
		console.log(rangeByteLength(new Uint16Array(8), 2, 5));
	},
	"passes evaluated bounds and reads byteLength on the captured method's result"() {
		const view = new Uint16Array(8);
		let start = 1;
		Object.defineProperty(view, "subarray", {
			configurable: true,
			get() {
				console.log("lookup");
				return function (lo, hi) {
					console.log("call", this === view, arguments.length, lo, hi);
					return {
						get byteLength() {
							console.log("read");
							return 42;
						},
					};
				};
			},
		});
		function nextStart() {
			Object.defineProperty(view, "subarray", {
				value: () => ({ byteLength: -1 }),
			});
			return start++;
		}
		console.log(view.subarray(nextStart(), 5).byteLength, start);
		console.log(rangeByteLength(view, 1, 5));
	},
	"observes a custom species getter installed by a bound"() {
		const view = new Uint16Array(8);
		let start = 1;
		function nextStart() {
			view.constructor = {
				get [Symbol.species]() {
					console.log("species getter");
					return class extends Uint32Array {
						constructor(buffer, offset, length) {
							console.log(buffer === view.buffer, offset, length);
							super(1);
						}
					};
				},
			};
			return start++;
		}
		console.log(view.subarray(nextStart(), 5).byteLength, start);
	},
	"preserves alignment errors from the species constructor"() {
		const view = new Uint16Array(8);
		view.constructor = { [Symbol.species]: Uint32Array };
		try {
			console.log(rangeExtents(view, 1, 2));
		} catch (error) {
			console.log(error.name);
		}
	},
	"reads changing species result getters at their original sites"() {
		const view = new Uint16Array(8);
		view.constructor = {
			[Symbol.species]: class extends Uint32Array {
				constructor(buffer, offset, length) {
					super(buffer, offset, length);
					console.log("species", offset, length);
				}
				get length() {
					Object.defineProperty(this, "byteLength", {
						get() {
							console.log("new byteLength");
							return 42;
						},
					});
					return 1;
				}
				get byteLength() {
					Object.defineProperty(this, "length", {
						get() {
							console.log("new length");
							return 37;
						},
					});
					return 4;
				}
			},
		};
		console.log(...rangeExtents(view, 2, 5), ...rangeExtentsBytesFirst(view, 2, 5));
	},
	"runs the captured replacement method once with evaluated bounds"() {
		const view = new Uint16Array(8);
		Object.defineProperty(view, "subarray", {
			configurable: true,
			get() {
				console.log("lookup");
				return function (...args) {
					console.log("call", this === view, args.length, ...args);
					return {
						get length() {
							console.log("length");
							return 4;
						},
						get byteLength() {
							console.log("byteLength");
							return 42;
						},
					};
				};
			},
		});
		function start() {
			console.log("start");
			Object.defineProperty(view, "subarray", {
				value: () => ({ length: 1, byteLength: 8 }),
			});
			return 2;
		}
		const part = view.subarray(start(), 5);
		const length = part.length;
		const byteLength = part.byteLength;
		console.log(length, byteLength, ...rangeExtents(view, 2, 5));
	},
	"reads each changed prototype getter independently"() {
		const view = new Uint16Array(8);
		Object.defineProperty(Uint16Array.prototype, "length", {
			get() {
				console.log("length", this.byteOffset);
				return 41;
			},
		});
		console.log(...rangeExtents(view, 2, 5));
		Object.defineProperty(Uint16Array.prototype, "byteLength", {
			get() {
				console.log("byteLength", this.byteOffset);
				return 42;
			},
		});
		console.log(...rangeExtentsBytesFirst(view, 2, 5));
	},
	"observes a prototype change between extent reads"() {
		const view = new Uint16Array(8);
		const part = view.subarray(2, 5);
		const length = part.length;
		Object.defineProperty(Uint16Array.prototype, "byteLength", { value: 42 });
		console.log(length, part.byteLength);
	},
};

const mutatesPrimordials = new Set([
	"calls a replacement length getter",
	"calls the resolved subarray with the original receiver and arguments",
	"coerces start before end and reads length after both",
	"reads the result through a replacement byteLength getter",
	"reads each changed prototype getter independently",
	"observes a prototype change between extent reads",
]);
const scenario = process.env.MAL_VIEW_EXTENT_CASE;
if (scenario === "list") console.log(Object.keys(cases).join("\n"));
else if (scenario === "list-locked")
	console.log(
		Object.keys(cases)
			.filter((name) => !mutatesPrimordials.has(name))
			.join("\n"),
	);
else cases[scenario]();
