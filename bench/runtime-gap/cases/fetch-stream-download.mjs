import * as http from "node:http";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// fetch() downloads a body that node:http streams in 64 KiB writes, consumed through
// response.body reads. Operations are KiB of body.
const CHUNK = Buffer.alloc(64 * 1024, 0x62);
const CHUNKS_PER_SCALE = 64;
const server = http.createServer(async (request, response) => {
	const chunks = Number(request.url.slice(1));
	response.writeHead(200, { "content-type": "application/octet-stream" });
	for (let index = 0; index < chunks; index++) {
		if (!response.write(CHUNK))
			await new Promise((resolve) => response.once("drain", resolve));
	}
	response.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

async function run(scale) {
	const chunks = CHUNKS_PER_SCALE * scale;
	const response = await fetch(`http://127.0.0.1:${port}/${chunks}`);
	const reader = response.body.getReader();
	let checksum = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		checksum += value.byteLength;
	}
	if (checksum !== chunks * CHUNK.length) throw new Error("Incomplete body");
	return { operations: checksum / 1024, checksum };
}

await runAsyncRuntimeGapCase("fetch-stream-download", run);
server.closeAllConnections();
server.close();
