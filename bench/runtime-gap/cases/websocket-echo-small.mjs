import { createHash } from "node:crypto";
import * as net from "node:net";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// The global WebSocket client against a minimal RFC 6455 echo server on node:net, which
// all three runtimes provide without packages. Sixteen small text messages stay in
// flight; the client sums the echoed counters.
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WINDOW = 16;

function serve(socket) {
	let pending = Buffer.alloc(0);
	let open = false;
	socket.on("data", (data) => {
		pending = pending.length === 0 ? data : Buffer.concat([pending, data]);
		if (!open) {
			const end = pending.indexOf("\r\n\r\n");
			if (end < 0) return;
			const text = pending.toString("latin1", 0, end);
			const head = text.toLowerCase();
			const field = head.indexOf("sec-websocket-key:") + "sec-websocket-key:".length;
			const lineEnd = head.indexOf("\r\n", field);
			const key = text.slice(field, lineEnd < 0 ? head.length : lineEnd).trim();
			const accept = createHash("sha1")
				.update(key + GUID)
				.digest("base64");
			socket.write(
				"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
					`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			open = true;
			pending = pending.subarray(end + 4);
		}
		const replies = [];
		let at = 0;
		while (pending.length - at >= 6) {
			const opcode = pending[at] & 0x0f;
			const length = pending[at + 1] & 0x7f;
			if (length >= 126) throw new Error("Echo server expects small frames");
			if (pending.length - at < 6 + length) break;
			const mask = pending.subarray(at + 2, at + 6);
			const payload = Buffer.allocUnsafe(length);
			for (let index = 0; index < length; index++) {
				payload[index] = pending[at + 6 + index] ^ mask[index & 3];
			}
			at += 6 + length;
			if (opcode === 0x8) {
				socket.end(Buffer.from([0x88, 0]));
				return;
			}
			replies.push(Buffer.from([0x80 | opcode, length]), payload);
		}
		pending = pending.subarray(at);
		if (replies.length > 0) socket.write(Buffer.concat(replies));
	});
}

const server = net.createServer(serve);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/`);
await new Promise((resolve, reject) => {
	socket.onopen = resolve;
	socket.onerror = reject;
});

function exchange(operations) {
	return new Promise((resolve, reject) => {
		let sent = 0;
		let received = 0;
		let checksum = 0;
		socket.onerror = reject;
		socket.onmessage = (event) => {
			checksum += Number(event.data);
			received++;
			if (sent < operations) socket.send(String(sent++));
			else if (received === operations) resolve(checksum);
		};
		while (sent < Math.min(WINDOW, operations)) socket.send(String(sent++));
	});
}

async function run(scale) {
	const operations = 512 * scale;
	const checksum = await exchange(operations);
	if (checksum !== (operations * (operations - 1)) / 2) throw new Error("Lost messages");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("websocket-echo-small", run);
await new Promise((resolve) => {
	socket.onclose = resolve;
	socket.close();
});
server.close();
