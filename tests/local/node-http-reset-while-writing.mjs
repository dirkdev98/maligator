import http from "node:http";
import net from "node:net";

// Fixture for tests/native/node-http-reset-while-writing.test.ts: a peer resets the
// connection while the other side still has a large write queued, many times over. Node
// keeps a socket's write interest while writes are queued, and kqueue on Darwin wakes a
// reset socket's writer before its reader, so every queued write fails with the write's
// own error. The rounds make a read that meets the reset first, which would cancel the
// write with ECANCELED instead, show up in the counts.

const ROUNDS = 100;
const QUEUED = Buffer.alloc(8 * 1024 * 1024, 121);

/** A queued write's error. The kernel decides whether a write after a reset reports
 * EPIPE or ECONNRESET. */
function describe(error) {
	if (!error) return String(error);
	const code = ["EPIPE", "ECONNRESET"].includes(error.code)
		? "EPIPE|ECONNRESET"
		: error.code;
	return `${error.syscall} ${code}`;
}

function tally(counts, error) {
	const key = describe(error);
	counts[key] = (counts[key] ?? 0) + 1;
}

const show = (counts) =>
	Object.entries(counts)
		.sort()
		.map(([key, count]) => `${key}=${count}`)
		.join(" ");

/** Responses whose client resets once the first bytes arrive. */
async function serverResponses() {
	const counts = {};
	let settle;
	const server = http.createServer((req, res) => {
		res.write(QUEUED, (error) => {
			tally(counts, error);
			settle();
		});
		res.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	for (let i = 0; i < ROUNDS; i++) {
		const settled = new Promise((resolve) => (settle = resolve));
		const socket = net.connect(server.address().port, "127.0.0.1", () =>
			socket.write("GET / HTTP/1.1\r\nHost: example.test\r\n\r\n"),
		);
		socket.on("error", () => {});
		socket.once("data", () => socket.resetAndDestroy());
		await settled;
	}
	server.close();
	return counts;
}

/** Uploads whose server resets once the first bytes arrive. */
async function clientUploads() {
	const counts = {};
	const peer = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", () => socket.resetAndDestroy());
	});
	await new Promise((resolve) => peer.listen(0, "127.0.0.1", resolve));
	for (let i = 0; i < ROUNDS; i++) {
		const request = http.request({
			port: peer.address().port,
			host: "127.0.0.1",
			method: "POST",
			path: "/upload",
		});
		request.on("error", () => {});
		request.write(QUEUED, (error) => tally(counts, error));
		request.end();
		await new Promise((resolve) => request.once("close", resolve));
	}
	peer.close();
	return counts;
}

console.log(`server response writes: ${show(await serverResponses())}`);
console.log(`client upload writes: ${show(await clientUploads())}`);
