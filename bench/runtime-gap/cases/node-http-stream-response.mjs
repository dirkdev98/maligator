import * as http from "node:http";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// The server streams 64 KiB writes with backpressure; the client counts response bytes.
// Operations are KiB so the per-unit cost keeps its resolution in the report.
const CHUNK = Buffer.alloc(64 * 1024, 0x61);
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
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

function download(chunks) {
	return new Promise((resolve, reject) => {
		http
			.get({ host: "127.0.0.1", port, path: `/${chunks}`, agent }, (response) => {
				let bytes = 0;
				response.on("data", (chunk) => {
					bytes += chunk.length;
				});
				response.on("end", () => resolve(bytes));
				response.on("error", reject);
			})
			.on("error", reject);
	});
}

async function run(scale) {
	const chunks = CHUNKS_PER_SCALE * scale;
	const checksum = await download(chunks);
	if (checksum !== chunks * CHUNK.length) throw new Error("Incomplete response");
	return { operations: checksum / 1024, checksum };
}

await runAsyncRuntimeGapCase("node-http-stream-response", run);
agent.destroy();
server.close();
