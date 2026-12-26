// A net server that never reads its sockets, fed by a client in the same process: one
// connection gets a bulk upload, another a trickle of one-byte segments.
import { once } from "node:events";
import * as net from "node:net";

const sockets = [];
const server = net.createServer((socket) => sockets.push(socket));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address();
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
	const client = net.connect(port, "127.0.0.1");
	await once(client, "connect");
	while (sockets.length === 0) await settle(1);
	return { client, socket: sockets.shift() };
}

const bulk = await connect();
const upload = Buffer.alloc(8 * 1024 * 1024, 0x61);
let uploadFlushed = false;
bulk.client.write(upload, (error) => {
	if (!error) uploadFlushed = true;
});
await settle(300);
const buffered = bulk.socket.readableLength;
const uploadPending = !uploadFlushed;
bulk.client.destroy();

const trickle = await connect();
trickle.client.setNoDelay(true);
const before = process.memoryUsage().rss;
for (let i = 0; i < 1000; i++) {
	trickle.client.write("x");
	await settle(1);
}
await settle(100);
const trickleBuffered = trickle.socket.readableLength;
const grownMiB = Math.round((process.memoryUsage().rss - before) / 1048576);
trickle.client.destroy();
server.close();
console.log(JSON.stringify({ buffered, uploadPending, trickleBuffered, grownMiB }));
