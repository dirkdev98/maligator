import { Buffer } from "node:buffer";

function bytes(buffer) {
	return new Uint8Array(buffer).byteLength;
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const cases = {
	"reads fixed buffer byte counts"() {
		console.log(bytes(new ArrayBuffer(Buffer.byteLength("abcdefghijklmnop"))));
	},
	"throws on a detached buffer"() {
		const buffer = new ArrayBuffer(16);
		buffer.transfer();
		try {
			bytes(buffer);
		} catch (error) {
			console.log(error.name);
		}
	},
	"reads resized buffers"() {
		const buffer = new ArrayBuffer(16, { maxByteLength: 32 });
		console.log(bytes(buffer));
		buffer.resize(31);
		console.log(bytes(buffer));
	},
	"reads shared buffer byte counts"() {
		console.log(bytes(new SharedArrayBuffer(17)));
	},
	"calls a replacement byteLength getter"() {
		Object.defineProperty(typedArrayPrototype, "byteLength", {
			get() {
				return this.length + 10;
			},
		});
		console.log(bytes(new ArrayBuffer(16)));
	},
	"reads a shadowing byteLength property"() {
		Object.defineProperty(Uint8Array.prototype, "byteLength", { value: 42 });
		console.log(bytes(new ArrayBuffer(16)));
	},
	"calls a replacement constructor"() {
		globalThis.Uint8Array = class {
			constructor(buffer) {
				this.byteLength = buffer.byteLength + 1;
			}
		};
		console.log(bytes(new ArrayBuffer(16)));
	},
	"preserves argument coercion"() {
		console.log(
			bytes({
				get length() {
					console.log("coercion");
					return 3;
				},
			}),
		);
	},
};
const scenario = process.env.MAL_VIEW_EXTENT_CASE;
if (scenario === "list") console.log(Object.keys(cases).join("\n"));
else cases[scenario]();
