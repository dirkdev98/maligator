import { once } from "node:events";
import * as http2 from "node:http2";
import { Duplex } from "node:stream";

// HTTP/2 over an in-memory connection whose ends deliver what the peer writes
// through one scratch buffer, overwritten as soon as a push was read, as a pooled
// transport would. Received DATA must not keep views of that buffer.

const SCRATCH_BYTES = 32 * 1024;
const BODY_BYTES = 200 * 1024;

class ReusingEnd extends Duplex {
	scratch = Buffer.alloc(SCRATCH_BYTES);
	peer = undefined;

	_read() {}

	_write(chunk, _encoding, callback) {
		const peer = this.peer;
		for (let offset = 0; offset < chunk.length;) {
			const size = Math.min(chunk.length - offset, peer.scratch.length);
			chunk.copy(peer.scratch, 0, offset, offset + size);
			peer.push(peer.scratch.subarray(0, size));
			// A chunk the stream buffered is still its own; only one it handed to its
			// reader at once is free to reuse.
			if (peer.readableLength === 0) peer.scratch.fill(0xee);
			else peer.scratch = Buffer.alloc(SCRATCH_BYTES);
			offset += size;
		}
		callback();
	}

	_final(callback) {
		this.peer.push(null);
		callback();
	}
}

function connectedPair() {
	const client = new ReusingEnd();
	const server = new ReusingEnd();
	client.peer = server;
	server.peer = client;
	return [client, server];
}

function checkData() {
	const body = Buffer.alloc(BODY_BYTES);
	for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;

	function describe(side, chunks) {
		const received = Buffer.concat(chunks);
		console.log(`${side}: ${received.length} bytes, intact ${received.equals(body)}`);
	}

	const [clientEnd, serverEnd] = connectedPair();
	const server = http2.createServer();
	server.on("stream", (stream) => {
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("end", () => {
			describe("server", chunks);
			stream.respond({ ":status": 200 });
			for (let offset = 0; offset < body.length; offset += 10 * 1024)
				stream.write(body.subarray(offset, offset + 10 * 1024));
			stream.end();
		});
	});
	server.emit("connection", serverEnd);

	const session = http2.connect("http://localhost", {
		createConnection: () => clientEnd,
	});
	const request = session.request({ ":method": "POST", ":path": "/" });
	for (let offset = 0; offset < body.length; offset += 10 * 1024)
		request.write(body.subarray(offset, offset + 10 * 1024));
	request.end();
	const chunks = [];
	request.on("data", (chunk) => chunks.push(chunk));
	request.on("end", () => {
		describe("client", chunks);
		session.close();
	});
}

async function checkControlPayloads() {
	const [clientEnd, serverEnd] = connectedPair();
	const server = http2.createServer();
	const peerReady = once(server, "session");
	server.emit("connection", serverEnd);
	const client = http2.connect("http://localhost", { createConnection: () => clientEnd });
	const [[peer]] = await Promise.all([peerReady, once(client, "connect")]);

	async function ping(text) {
		const received = once(peer, "ping");
		const acknowledged = new Promise((resolve, reject) => {
			if (
				!client.ping(Buffer.from(text), (error, _duration, bytes) => {
					if (error) reject(error);
					else resolve(bytes);
				})
			)
				reject(new Error("PING refused"));
		});
		const [[incoming], ack] = await Promise.all([received, acknowledged]);
		return [incoming, ack];
	}

	const first = await ping("ping-one");
	const second = await ping("ping-two");
	const close = once(client, "goaway");
	peer.goaway(0, 0, Buffer.from("closing"));
	const [code, _last, debug] = await close;

	console.log(first.map((bytes) => bytes.toString("utf8")).join(" "));
	console.log(second.map((bytes) => bytes.toString("utf8")).join(" "));
	console.log(code, debug.toString("utf8"));
	client.destroy();
	peer.destroy();
}

if (process.env.MAL_HTTP2_CONTROL_EVENTS === "1") await checkControlPayloads();
else checkData();
