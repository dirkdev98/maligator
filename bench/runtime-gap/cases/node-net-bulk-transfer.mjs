import * as net from "node:net";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// One loopback TCP connection carries every iteration: the client writes 64 KiB chunks
// with backpressure and the server counts received bytes. Operations are KiB.
const CHUNK = Buffer.alloc(64 * 1024, 0x64);
const CHUNKS_PER_SCALE = 128;
let received = 0;
let target = 0;
let reached;
const server = net.createServer((socket) => {
	socket.on("data", (chunk) => {
		received += chunk.length;
		if (received >= target && reached !== undefined) {
			const resolve = reached;
			reached = undefined;
			resolve();
		}
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const client = net.connect(server.address().port, "127.0.0.1");
await new Promise((resolve, reject) => {
	client.once("connect", resolve);
	client.once("error", reject);
});

async function run(scale) {
	const chunks = CHUNKS_PER_SCALE * scale;
	const start = received;
	target = start + chunks * CHUNK.length;
	const arrived = new Promise((resolve) => {
		reached = resolve;
	});
	for (let index = 0; index < chunks; index++) {
		if (!client.write(CHUNK))
			await new Promise((resolve) => client.once("drain", resolve));
	}
	await arrived;
	const checksum = received - start;
	if (checksum !== chunks * CHUNK.length) throw new Error("Unexpected transfer size");
	return { operations: checksum / 1024, checksum };
}

await runAsyncRuntimeGapCase("node-net-bulk-transfer", run);
client.destroy();
server.close();
