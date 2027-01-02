import { Buffer } from "node:buffer";

function observe(name, run) {
	try {
		console.log(name, JSON.stringify(run()));
	} catch (error) {
		console.log(name, error.name, error.code, error.message);
	}
}
const backing = new ArrayBuffer(8, { maxByteLength: 16 });
const bytes = Buffer.from(backing, 2, 4);
const empty = Buffer.alloc(0);
const prefix = Buffer.from([0x61]);
function viewInfo(view) {
	return [view.buffer === backing, view.byteOffset, [...view]];
}
for (const state of ["attached", "shrunken", "regrown", "detached"]) {
	console.log(state);
	if (state === "shrunken") backing.resize(1);
	if (state === "regrown") backing.resize(8);
	if (state === "detached") backing.transfer();
	observe("write", () => bytes.writeUInt32BE(0x61626364));
	observe("read", () => bytes.readUInt32BE(0));
	observe("variable read", () => bytes.readIntLE(0, 3));
	observe("float write", () => bytes.writeFloatBE(1.5));
	observe("string write", () => bytes.write("abc"));
	observe("string write offset", () => bytes.write("x", 1));
	observe("equals", () => bytes.equals(empty));
	observe("equals argument", () => empty.equals(bytes));
	observe("compare", () => bytes.compare(prefix));
	observe("compare range", () => bytes.compare(prefix, 2));
	observe("compare end", () => prefix.compare(bytes, 0, 1));
	observe("static compare", () => Buffer.compare(prefix, bytes));
	observe("subarray", () => viewInfo(bytes.subarray(0, 2)));
	observe("slice", () => viewInfo(bytes.slice(-2)));
	observe("toString", () => bytes.toString("hex"));
	if (bytes.length === 0) {
		observe("empty encoding", () => bytes.toString("unknown"));
		observe("write encoding", () => bytes.write("x", "unknown"));
		observe("write argument", () => bytes.write(42));
	}
}
