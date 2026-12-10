// A fetched response body is a readable byte stream, as undici's is, so a BYOB reader
// reads it. Every line must match Node.
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";

// Random bytes, so a chunk delivered at the wrong offset cannot match by repetition.
const body = new Uint8Array(120_000);
for (let offset = 0; offset < body.length; offset += 65_536)
	crypto.getRandomValues(body.subarray(offset, offset + 65_536));
const gzipped = gzipSync(body);

// The body goes out in pieces, so it reaches the client in several reads.
function sendInPieces(response, bytes, done = () => response.end()) {
	let offset = 0;
	const next = () => {
		if (offset >= bytes.length) return done();
		const piece = bytes.subarray(offset, offset + 16_384);
		offset += piece.length;
		response.write(piece, () => setImmediate(next));
	};
	next();
}

const server = createServer((request, response) => {
	switch (request.url) {
		case "/gzip":
			response.writeHead(200, { "content-encoding": "gzip" });
			sendInPieces(response, gzipped);
			return;
		case "/late":
			// The head arrives well before the body, so a read waits for it.
			response.writeHead(200, { "content-length": String(body.length) });
			response.flushHeaders();
			setTimeout(() => sendInPieces(response, body), 200);
			return;
		case "/cut":
			response.writeHead(200, { "content-length": String(body.length * 2) });
			sendInPieces(response, body, () => response.destroy());
			return;
		default:
			response.writeHead(200, { "content-length": String(body.length) });
			sendInPieces(response, body);
	}
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

function matches(bytes, offset) {
	const expected = body.subarray(offset, offset + bytes.length);
	return expected.length === bytes.length && Buffer.compare(expected, bytes) === 0;
}

/** Reads to the end, passing each result's buffer back as the next view. */
async function readAll(reader, view, options) {
	const sizes = [];
	let total = 0;
	let same = true;
	let detached = true;
	for (;;) {
		const given = view;
		const elements = view instanceof DataView ? view.byteLength : view.length;
		const { value, done } = await reader.read(view, options);
		detached &&= given.buffer.byteLength === 0;
		const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		same &&= matches(bytes, total);
		total += bytes.length;
		if (done) return { sizes, total, same, detached, last: value };
		sizes.push(bytes.length);
		const Type = value.constructor;
		view =
			Type === DataView
				? new DataView(value.buffer, value.byteOffset, elements)
				: new Type(value.buffer, value.byteOffset, elements);
	}
}

{
	const response = await fetch(origin);
	const before = { locked: response.body.locked, used: response.bodyUsed };
	const reader = response.body.getReader({ mode: "byob" });
	const read = await readAll(reader, new Uint8Array(1021));
	await reader.closed;
	console.log(
		"small views:",
		JSON.stringify({
			before,
			locked: response.body.locked,
			used: response.bodyUsed,
			total: read.total,
			same: read.same,
			detached: read.detached,
			largest: Math.max(...read.sizes),
			last: [
				read.last.constructor.name,
				read.last.byteLength,
				read.last.buffer.byteLength,
			],
		}),
	);
}

{
	const response = await fetch(origin);
	const reader = response.body.getReader({ mode: "byob" });
	const read = await readAll(
		reader,
		new Uint8Array(new ArrayBuffer(1 << 20), 16, 500_000),
	);
	console.log(
		"large view:",
		JSON.stringify({
			total: read.total,
			same: read.same,
			offset: read.last.byteOffset,
			buffer: read.last.buffer.byteLength,
		}),
	);
}

{
	const response = await fetch(origin);
	const reader = response.body.getReader({ mode: "byob" });
	const read = await readAll(reader, new Uint8Array(50_000), { min: 50_000 });
	console.log(
		"min:",
		JSON.stringify({ sizes: read.sizes, last: read.last.byteLength, same: read.same }),
	);
}

{
	const response = await fetch(origin);
	const reader = response.body.getReader({ mode: "byob" });
	const words = await readAll(reader, new Uint32Array(1000));
	console.log("Uint32Array:", words.total, words.same, words.last.constructor.name);
}

{
	const response = await fetch(origin);
	const reader = response.body.getReader({ mode: "byob" });
	const read = await readAll(reader, new DataView(new ArrayBuffer(4096)));
	console.log("DataView:", read.total, read.same, read.last.constructor.name);
}

{
	const response = await fetch(origin);
	const reader = response.body.getReader({ mode: "byob" });
	const first = await reader.read(new Uint8Array(1000));
	reader.releaseLock();
	const states = { locked: response.body.locked, used: response.bodyUsed };
	let total = first.value.byteLength;
	let same = matches(first.value, 0);
	for await (const chunk of response.body) {
		same &&= matches(chunk, total);
		total += chunk.byteLength;
	}
	const text = await response.text().then(
		() => "resolved",
		(error) => error.name,
	);
	console.log("release between reads:", JSON.stringify({ states, total, same, text }));
}

{
	const response = await fetch(`${origin}/late`);
	const reader = response.body.getReader({ mode: "byob" });
	const pending = reader.read(new Uint8Array(1000)).then(
		() => "resolved",
		(error) => error.name,
	);
	reader.releaseLock();
	const rejected = await pending;
	let total = 0;
	let same = true;
	const rest = response.body.getReader();
	for (let chunk; !(chunk = await rest.read()).done;) {
		same &&= matches(chunk.value, total);
		total += chunk.value.byteLength;
	}
	console.log("release during a read:", rejected, total, same);
}

{
	const response = await fetch(origin);
	const copy = response.clone();
	const first = await readAll(
		copy.body.getReader({ mode: "byob" }),
		new Uint8Array(4096),
	);
	const second = await readAll(
		response.body.getReader({ mode: "byob" }),
		new Uint8Array(8192),
	);
	console.log("clone:", first.total, first.same, second.total, second.same);
}

{
	const response = await fetch(`${origin}/gzip`);
	const read = await readAll(
		response.body.getReader({ mode: "byob" }),
		new Uint8Array(8192),
	);
	console.log("gzip:", read.total, read.same, read.detached);
}

{
	const response = await fetch(`${origin}/late`);
	const reader = response.body.getReader({ mode: "byob" });
	const pending = reader.read(new Uint8Array(1000));
	await reader.cancel("stop");
	const { value, done } = await pending;
	console.log("cancel:", done, value);
}

{
	const response = await fetch(`${origin}/cut`);
	const reader = response.body.getReader({ mode: "byob" });
	const outcome = await readAll(reader, new Uint8Array(4096)).then(
		(read) => `resolved ${read.total}`,
		(error) => `${error.name} ${error.message}`,
	);
	console.log("cut:", outcome);
}

server.close();
