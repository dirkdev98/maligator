// A page that replaces the stream controllers' methods changes its own streams, but
// fetch feeds a response body through the stream's abstract operations.
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";

const calls = [];
for (const Controller of [
	ReadableStreamDefaultController,
	ReadableByteStreamController,
]) {
	for (const name of ["enqueue", "close", "error"]) {
		Controller.prototype[name] = function () {
			calls.push(name);
			throw new Error(`patched ${Controller.name}.${name}`);
		};
	}
}

for (const type of [undefined, "bytes"]) {
	new ReadableStream({
		type,
		start(controller) {
			try {
				controller.enqueue(new Uint8Array(1));
			} catch (error) {
				console.log("page stream:", error.message);
			}
		},
	});
}
calls.length = 0;

const text = "fetched body ".repeat(20_000);
const server = createServer((request, response) => {
	if (request.url === "/gzip") {
		response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(text));
	} else if (request.url === "/cut") {
		response.writeHead(200, { "content-length": String(text.length * 2) });
		response.write(text, () => response.destroy());
	} else {
		response.end(text);
	}
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let received = 0;
for await (const chunk of (await fetch(`${origin}/plain`)).body)
	received += chunk.byteLength;
console.log("plain:", received === text.length);
console.log("gzip:", (await (await fetch(`${origin}/gzip`)).text()) === text);
try {
	await (await fetch(`${origin}/cut`)).arrayBuffer();
	console.log("cut: resolved");
} catch (error) {
	console.log("cut:", error.name);
}
console.log("patched calls:", calls.length);
server.close();
