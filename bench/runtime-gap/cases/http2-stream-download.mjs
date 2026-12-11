import * as http2 from "node:http2";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// One cleartext HTTP/2 session carries every iteration; each iteration opens a stream
// whose response the server writes in 64 KiB chunks with backpressure. Operations are KiB.
const CHUNK = Buffer.alloc(64 * 1024, 0x66);
const CHUNKS_PER_SCALE = 64;
const server = http2.createServer();
server.on("stream", async (stream, headers) => {
	const chunks = Number(headers[":path"].slice(1));
	stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
	for (let index = 0; index < chunks; index++) {
		if (!stream.write(CHUNK))
			await new Promise((resolve) => stream.once("drain", resolve));
	}
	stream.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const session = http2.connect(`http://127.0.0.1:${server.address().port}`);
await new Promise((resolve, reject) => {
	session.once("connect", resolve);
	session.once("error", reject);
});

function download(chunks) {
	return new Promise((resolve, reject) => {
		const stream = session.request({ ":path": `/${chunks}` });
		let bytes = 0;
		stream.on("data", (chunk) => {
			bytes += chunk.length;
		});
		stream.on("end", () => resolve(bytes));
		stream.on("error", reject);
		stream.end();
	});
}

async function run(scale) {
	const chunks = CHUNKS_PER_SCALE * scale;
	const checksum = await download(chunks);
	if (checksum !== chunks * CHUNK.length) throw new Error("Incomplete stream");
	return { operations: checksum / 1024, checksum };
}

await runAsyncRuntimeGapCase("http2-stream-download", run);
session.close();
server.close();
