// writableNeedDrain reports a refused write until drain, unless the stream is ending or destroyed.
import { createServer, connect } from "node:net";
import { Duplex, Writable } from "node:stream";

function heldWrites(Kind) {
	const callbacks = [];
	const stream = new Kind({
		highWaterMark: 4,
		write(chunk, encoding, callback) {
			callbacks.push(callback);
		},
		read() {},
	});
	const release = () => {
		while (callbacks.length > 0) callbacks.shift()();
	};
	return { stream, release };
}

for (const Kind of [Writable, Duplex]) {
	const { stream, release } = heldWrites(Kind);
	console.log(`${Kind.name} fresh:`, stream.writableNeedDrain);
	console.log(
		`${Kind.name} under the mark:`,
		stream.write("ab"),
		stream.writableNeedDrain,
	);
	console.log(`${Kind.name} refused:`, stream.write("cdef"), stream.writableNeedDrain);
	await new Promise((resolve) => {
		stream.once("drain", resolve);
		release();
	});
	console.log(`${Kind.name} drained:`, stream.writableNeedDrain);

	stream.write("abcdef");
	stream.end();
	console.log(`${Kind.name} ending:`, stream.writableNeedDrain);
	release();

	const destroyed = heldWrites(Kind).stream;
	destroyed.on("error", () => {});
	destroyed.write("abcdef");
	destroyed.destroy();
	console.log(`${Kind.name} destroyed:`, destroyed.writableNeedDrain);
}

const server = createServer({ pauseOnConnect: true });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const socket = connect(server.address().port, "127.0.0.1");
await new Promise((resolve) => socket.once("connect", resolve));
console.log(
	"socket refused:",
	socket.write(Buffer.alloc(8 * 1024 * 1024)),
	socket.writableNeedDrain,
);
socket.destroy();
console.log("socket destroyed:", socket.writableNeedDrain);
server.close();
