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

const session = http2.connect("http://localhost", { createConnection: () => clientEnd });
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
