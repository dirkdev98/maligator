import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mal-fs-batches-")));
const at = (name) => path.join(root, name);
const digest = (file) =>
	createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);

function track(stream, events) {
	for (const name of ["open", "ready", "finish", "close"]) {
		stream.on(name, () => events.push(name));
	}
	stream.on("error", (error) => events.push(`error:${error.code}`));
	return new Promise((resolve) => stream.on("close", resolve));
}

async function queuedWrites() {
	const file = at("queued.txt");
	const stream = fs.createWriteStream(file);
	const events = [];
	const closed = track(stream, events);
	const callbacks = [];
	for (let i = 0; i < 200; i++) {
		stream.write(`line ${i}\n`, (error) => callbacks.push(error ?? i));
	}
	stream.write(Buffer.from("buffer\n"), () => callbacks.push("buffer"));
	stream.write(new Uint8Array([0x75, 0x38, 0x0a]), () => callbacks.push("u8"));
	stream.write("68657820, ", "hex", () => callbacks.push("hex"));
	stream.end("YmFzZTY0Cg==", "base64", () => callbacks.push("end"));
	await closed;
	const ordered = callbacks.slice(0, 200).every((value, index) => value === index);
	console.log(
		"queued",
		events.join(" "),
		stream.bytesWritten,
		fs.statSync(file).size,
		ordered,
		callbacks.slice(200).join(","),
		JSON.stringify(fs.readFileSync(file, "utf8").slice(-26)),
	);
}

async function largeBacklog() {
	const file = at("backlog.bin");
	const stream = fs.createWriteStream(file);
	const events = [];
	const closed = track(stream, events);
	const hash = createHash("sha256");
	const callbacks = [];
	for (let i = 0; i < 48; i++) {
		const chunk = Buffer.alloc(100_000 + i, i);
		hash.update(chunk);
		stream.write(chunk, () => callbacks.push(i));
		const text = `text ${i} \u00e9\n`;
		hash.update(text);
		stream.write(text);
	}
	stream.end();
	await closed;
	console.log(
		"backlog",
		events.join(" "),
		stream.bytesWritten,
		fs.statSync(file).size,
		callbacks.every((value, index) => value === index) && callbacks.length,
		digest(file) === hash.digest("hex").slice(0, 16),
	);
}

async function corkedBatch() {
	const file = at("corked.txt");
	const stream = fs.createWriteStream(file, { highWaterMark: 64 });
	const events = [];
	const closed = track(stream, events);
	stream.cork();
	const results = [];
	for (let i = 0; i < 10; i++) results.push(stream.write(`${i}`.repeat(10)));
	console.log("corked writes", results.join(","), stream.writableLength);
	process.nextTick(() => stream.uncork());
	await new Promise((resolve) => stream.once("drain", resolve));
	console.log("drained", stream.bytesWritten, stream.writableLength);
	stream.end();
	await closed;
	console.log("corked", events.join(" "), fs.readFileSync(file, "utf8"));
}

async function positioned() {
	const file = at("positioned.txt");
	fs.writeFileSync(file, "-".repeat(40));
	const stream = fs.createWriteStream(file, { flags: "r+", start: 5 });
	const events = [];
	const closed = track(stream, events);
	stream.cork();
	for (const part of ["alpha", "beta", "gamma"]) stream.write(part);
	stream.uncork();
	stream.write("delta");
	stream.end("!");
	await closed;
	console.log(
		"positioned",
		events.join(" "),
		stream.bytesWritten,
		fs.readFileSync(file, "utf8"),
	);
}

async function transferredBatch() {
	const file = at("transferred.bin");
	const stream = fs.createWriteStream(file, { start: 3 });
	const events = [];
	const closed = track(stream, events);
	await new Promise((resolve) => stream.once("ready", resolve));
	const chunks = [Buffer.alloc(64 * 1024, 0x61), Buffer.alloc(32 * 1024, 0x62)];
	const expected = Buffer.concat([Buffer.alloc(3), ...chunks]);
	stream.cork();
	for (const chunk of chunks) stream.write(chunk);
	stream.uncork();
	for (const chunk of chunks) chunk.buffer.transfer();
	stream.end();
	await closed;
	console.log(
		"transferred batch",
		stream.bytesWritten,
		fs.readFileSync(file).equals(expected),
	);
}

async function failedWrites() {
	const file = at("readonly.txt");
	fs.writeFileSync(file, "x");
	const fd = fs.openSync(file, "r");
	const stream = fs.createWriteStream(null, { fd });
	const events = [];
	const closed = track(stream, events);
	const callbacks = [];
	for (let i = 0; i < 5; i++)
		stream.write("nope", (error) => callbacks.push(error?.code ?? "ok"));
	await closed;
	console.log(
		"failed",
		events.join(" "),
		callbacks.join(","),
		stream.bytesWritten,
		stream.destroyed,
	);
}

async function destroyedWhileWriting() {
	const file = at("destroyed.bin");
	const stream = fs.createWriteStream(file);
	const events = [];
	const closed = track(stream, events);
	await new Promise((resolve) => stream.once("open", resolve));
	const callbacks = [];
	stream.write(Buffer.alloc(1 << 20, 0x61), (error) =>
		callbacks.push(error?.code ?? "ok"),
	);
	stream.destroy();
	console.log("destroy called", stream.destroyed, stream.fd === null);
	await closed;
	console.log(
		"destroyed",
		events.join(" "),
		callbacks.join(","),
		stream.fd,
		fs.statSync(file).size,
	);
}

async function destroyedWithError() {
	const file = at("destroyed-error.bin");
	const stream = fs.createWriteStream(file);
	const events = [];
	const closed = track(stream, events);
	await new Promise((resolve) => stream.once("ready", resolve));
	const callbacks = [];
	stream.write(Buffer.alloc(1 << 16, 0x62), (error) =>
		callbacks.push(error?.code ?? "ok"),
	);
	stream.destroy(Object.assign(new Error("stop"), { code: "ESTOP" }));
	await closed;
	console.log("destroyed with error", events.join(" "), callbacks.join(","));
}

async function writesBeforeOpen() {
	const file = at("early.txt");
	const stream = fs.createWriteStream(file);
	const events = [];
	const closed = track(stream, events);
	stream.cork();
	stream.write("one ");
	stream.write("two ");
	stream.uncork();
	stream.write("three ");
	stream.write("four");
	console.log("before open", stream.pending, stream.writableLength);
	stream.end();
	await closed;
	console.log(
		"early",
		events.join(" "),
		stream.bytesWritten,
		fs.readFileSync(file, "utf8"),
	);
}

async function copiedFile() {
	const source = at("source.bin");
	// A repeating prime-length pattern still tells misplaced chunks apart, and filling it
	// natively keeps the GC-stress run from spending half a minute in a byte loop.
	const pattern = Buffer.alloc(251);
	for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 7 + (i >> 3)) & 0xff;
	const bytes = Buffer.alloc(3 * 65536 + 123, pattern);
	fs.writeFileSync(source, bytes);
	const copy = at("copy.bin");
	const reader = fs.createReadStream(source, {
		start: 1000,
		end: bytes.length - 2000,
		highWaterMark: 4096,
	});
	const writer = fs.createWriteStream(copy, { highWaterMark: 1024 });
	await pipeline(reader, writer);
	const expected = createHash("sha256")
		.update(bytes.subarray(1000, bytes.length - 1999))
		.digest("hex")
		.slice(0, 16);
	console.log("pipeline", writer.bytesWritten, digest(copy) === expected);
}

try {
	await queuedWrites();
	await largeBacklog();
	await corkedBatch();
	await positioned();
	await transferredBatch();
	await failedWrites();
	await destroyedWhileWriting();
	await destroyedWithError();
	await writesBeforeOpen();
	await copiedFile();
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
