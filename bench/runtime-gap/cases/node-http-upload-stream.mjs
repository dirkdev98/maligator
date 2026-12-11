import * as http from "node:http";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// http.request streams a chunked upload in 64 KiB writes with backpressure; the server
// counts the body and answers with its length. Operations are KiB of request body.
const CHUNK = Buffer.alloc(64 * 1024, 0x63);
const CHUNKS_PER_SCALE = 64;
const server = http.createServer((request, response) => {
	let bytes = 0;
	request.on("data", (chunk) => {
		bytes += chunk.length;
	});
	request.on("end", () => {
		const body = String(bytes);
		response.writeHead(200, {
			"content-type": "text/plain",
			"content-length": body.length,
		});
		response.end(body);
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

async function upload(chunks) {
	let request;
	const answer = new Promise((resolve, reject) => {
		request = http.request(
			{ host: "127.0.0.1", port, method: "POST", path: "/", agent },
			(response) => {
				let body = "";
				response.setEncoding("latin1");
				response.on("data", (chunk) => {
					body += chunk;
				});
				response.on("end", () => resolve(Number(body)));
				response.on("error", reject);
			},
		);
		request.on("error", reject);
	});
	for (let index = 0; index < chunks; index++) {
		if (!request.write(CHUNK))
			await new Promise((resolve) => request.once("drain", resolve));
	}
	request.end();
	return answer;
}

async function run(scale) {
	const chunks = CHUNKS_PER_SCALE * scale;
	const checksum = await upload(chunks);
	if (checksum !== chunks * CHUNK.length) throw new Error("Incomplete upload");
	return { operations: checksum / 1024, checksum };
}

await runAsyncRuntimeGapCase("node-http-upload-stream", run);
agent.destroy();
server.close();
