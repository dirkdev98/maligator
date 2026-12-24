// http.websocketMask() and websocketUnmask(), which `ws` uses for payloads that are not short.
import { websocketMask, websocketUnmask } from "node:http";

const hex = (view) =>
	Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("hex");
const attempt = (label, action) => {
	try {
		console.log(label, action());
	} catch (error) {
		console.log(label, error.name, error.code, error.message);
	}
};
const text = "abcdefghijklmnopqrstuvwxyz0123456789";
const source = Buffer.from(text);
const key = Buffer.from([1, 2, 3, 4]);

console.log(websocketMask.length, websocketUnmask.length);
const masked = Buffer.alloc(40);
console.log(websocketMask(source, key, masked, 2, 36), hex(masked));
console.log(
	websocketUnmask(masked.subarray(2, 38), key),
	masked.toString("latin1", 2, 38),
);

const forward = Buffer.from("0123456789abcdef");
websocketMask(forward.subarray(0, 10), key, forward, 3, 10);
const backward = Buffer.from("0123456789abcdef");
websocketMask(backward.subarray(3, 13), key, backward, 0, 10);
console.log("overlapping", hex(forward), hex(backward));

const words = new Uint16Array(4);
websocketMask(
	new DataView(new ArrayBuffer(9), 1),
	new DataView(key.buffer, key.byteOffset, 4),
	words,
	1,
	5,
);
console.log("other views", hex(words));

const shared = new Uint8Array(new SharedArrayBuffer(6));
websocketMask(source, key, shared, 1, 5);
console.log("shared", hex(shared));

for (const [label, ...values] of [
	["source", "text", key, masked, 0, 1],
	["mask", source, "1234", masked, 0, 1],
	["mask length", source, new Uint8Array(3), masked, 0, 1],
	["output", source, key, new ArrayBuffer(8), 0, 1],
	["no offset", source, key, masked],
	["fractional offset", source, key, masked, 0.5, 1],
	["offset", source, key, masked, 41, 0],
	["length", source, key, masked, 0, 37],
	["room", source, key, masked, 5, 36],
])
	attempt(label, () => websocketMask(...values));
attempt("buffer", () => websocketUnmask(null, key));
