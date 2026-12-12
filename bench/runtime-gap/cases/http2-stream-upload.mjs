import { once } from "node:events";
import * as http2 from "node:http2";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const CHUNK_BYTES = 64 * 1024;
const chunks = [Buffer.alloc(CHUNK_BYTES, 0x31), Buffer.alloc(CHUNK_BYTES, 0x32)];
const server = http2.createServer();
server.on("stream", (stream) => {
	let bytes = 0;
	stream.on("data", (chunk) => {
		const last = bytes + chunk.length - 1;
		if (
			chunk[0] !== 0x31 + (Math.floor(bytes / CHUNK_BYTES) & 1) ||
			chunk[chunk.length - 1] !== 0x31 + (Math.floor(last / CHUNK_BYTES) & 1)
		)
			throw new Error("HTTP/2 upload payload mismatch");
		bytes += chunk.length;
	});
	stream.on("end", () => {
		stream.respond({ ":status": 200 });
		stream.end(String(bytes));
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const session = http2.connect(`http://127.0.0.1:${server.address().port}`);
await once(session, "connect");

async function upload(scale) {
	const count = 64 * scale;
	const stream = session.request({ ":method": "POST", ":path": "/" });
	let response = "";
	stream.on("data", (chunk) => {
		response += chunk.toString();
	});
	const ended = once(stream, "end");
	for (let index = 0; index < count; index++) {
		if (!stream.write(chunks[index & 1])) await once(stream, "drain");
	}
	stream.end();
	await ended;
	const checksum = Number(response);
	if (checksum !== count * CHUNK_BYTES) throw new Error("Incomplete HTTP/2 upload");
	return { operations: checksum / 1024, checksum };
}

await runAsyncRuntimeGapCase("http2-stream-upload", upload);
session.close();
server.close();
