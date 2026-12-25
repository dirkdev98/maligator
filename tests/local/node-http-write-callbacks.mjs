import http from "node:http";
import net from "node:net";
import os from "node:os";

// Fixture for tests/native/node-http-write-callbacks.test.ts: a sent write's callback
// gets null, and a write on a destroyed message calls back with ERR_STREAM_DESTROYED
// on the next tick instead of emitting 'error'. A write on an ended message does emit
// one, and never throws. When a response fails while ending,
// end() callbacks share one error, also those of end() calls made later. Writes that
// fail in flight get the failed write's system error, or ECANCELED once a failed read
// has destroyed the socket, on either side of the exchange.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const describe = (error) => (error ? `${error.code}: ${error.message}` : String(error));
let uploadEnd = "pending";

/** A failed socket call's system error. The platform's readiness order decides whether
 * the read or the write sees the peer's reset first, and the kernel whether a failed call
 * reports EPIPE or ECONNRESET. */
function describeSystem(error) {
	if (!(error instanceof Error)) return String(error);
	const syscall = ["read", "write"].includes(error.syscall)
		? "read|write"
		: error.syscall;
	const code = ["EPIPE", "ECONNRESET"].includes(error.code)
		? "EPIPE|ECONNRESET"
		: error.code;
	const consistent =
		error.message === `${error.syscall} ${error.code}` &&
		error.errno === -os.constants.errno[error.code];
	return `${syscall} ${code} consistent=${consistent} keys=${Object.keys(error)}`;
}

/** Whether every error passed to it is the first one. */
function sameError() {
	let first;
	return (error) => {
		first ??= error;
		return error === first;
	};
}

/** A response whose client leaves while its end() still flushes a large body. */
async function abandonedWhileEnding(res) {
	const events = [];
	let endError;
	res.on("close", () => events.push("close"));
	const same = sameError();
	res.write("y".repeat(8 * 1024 * 1024), (error) =>
		events.push(`write callback ${describeSystem(error)} same=${same(error)}`),
	);
	res.end("z", (error) => {
		endError = error;
		events.push(`end callback ${describeSystem(error)} same=${same(error)}`);
		res.end((nested) =>
			events.push(`nested end callback same error=${nested === endError}`),
		);
		events.push("nested end returned");
	});
	await new Promise((resolve) => res.once("close", resolve));
	await delay(20);
	res.end((late) =>
		events.push(`end after close callback same error=${late === endError}`),
	);
	events.push("end after close returned");
	await delay(20);
	console.log(`abandoned: ${events.join(" | ")}`);
}

const server = http.createServer(async (req, res) => {
	if (req.url === "/upload") {
		req.resume();
		req.on("end", () => res.end("stored", (error) => (uploadEnd = describe(error))));
		return;
	}
	if (req.url === "/abandoned") return abandonedWhileEnding(res);
	const events = [];
	res.on("error", (error) => events.push(`error ${describe(error)}`));
	res.on("close", () => events.push("close"));
	res.write("partial", (error) => events.push(`sent write callback ${describe(error)}`));
	await new Promise((resolve) => res.once("close", resolve));
	events.push(
		`write after close returns ${res.write("late", (error) => events.push(`late write callback ${describe(error)}`))}`,
	);
	events.push("write returned");
	await delay(50);
	console.log(`server: ${events.join(" | ")}`);
});

server.listen(0, "127.0.0.1", async () => {
	const { port } = server.address();
	const socket = net.connect(port, "127.0.0.1", () =>
		socket.write("GET /gone HTTP/1.1\r\nHost: example.test\r\n\r\n"),
	);
	socket.once("data", () => socket.destroy());
	await delay(300);
	const reader = net.connect(port, "127.0.0.1", () =>
		reader.write("GET /abandoned HTTP/1.1\r\nHost: example.test\r\n\r\n"),
	);
	reader.once("data", () => reader.destroy());
	await delay(300);

	const events = [];
	const upload = http.request(
		{ port, host: "127.0.0.1", method: "POST", path: "/upload" },
		(res) => {
			res.resume();
			res.on("end", async () => {
				console.log(`client: ${events.join(" | ")}`);
				const destroyed = http.request({
					port,
					host: "127.0.0.1",
					method: "POST",
					path: "/upload",
				});
				destroyed.on("error", (error) =>
					console.log(`destroyed request error ${error.code}`),
				);
				destroyed.destroy();
				const returned = destroyed.write("late", (error) =>
					console.log(`destroyed request write callback ${describe(error)}`),
				);
				console.log(`destroyed request write returns ${returned}`);
				await delay(50);
				console.log(`server end callback ${uploadEnd}`);
				server.close();
				uploadToClosingPeer();
			});
		},
	);
	upload.write("first", (error) => events.push(`write callback ${describe(error)}`));
	upload.end("last", (error) => events.push(`end callback ${describe(error)}`));
});

/** An upload whose server hangs up after its first bytes. */
function uploadToClosingPeer() {
	const peer = net.createServer((socket) => socket.once("data", () => socket.destroy()));
	peer.listen(0, "127.0.0.1", async () => {
		const events = [];
		const same = sameError();
		const request = http.request({
			port: peer.address().port,
			host: "127.0.0.1",
			method: "POST",
			path: "/upload",
		});
		request.on("error", (error) =>
			events.push(`error ${describeSystem(error)} same=${same(error)}`),
		);
		request.on("close", () => events.push("close"));
		for (let i = 0; i < 3; i++) {
			request.write("y".repeat(4 * 1024 * 1024), (error) =>
				events.push(`write callback ${describeSystem(error)} same=${same(error)}`),
			);
		}
		request.end("z", (error) =>
			events.push(`end callback ${describeSystem(error)} same=${same(error)}`),
		);
		await new Promise((resolve) => request.once("close", resolve));
		await delay(20);
		console.log(`upload to closing peer: ${events.join(" | ")}`);
		peer.close();
		writeBothEndedMessages();
	});
}

/** What write() and end() report on a message that ended, the body of which still arrives. */
async function writeEnded(message) {
	const events = [];
	const report = (what) => (error) => events.push(`${what} ${describe(error)}`);
	message.on("error", report("error"));
	message.end("body");
	events.push(`write returns ${message.write("late", report("write callback"))}`);
	events.push(
		`end returns the message ${message.end("late", report("end callback")) === message}`,
	);
	await new Promise((resolve) => message.once("close", resolve));
	return events.join(" | ");
}

function writeBothEndedMessages() {
	const receiver = http.createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		console.log(`received ${body}`);
		console.log(`ended response: ${await writeEnded(response)}`);
		receiver.close();
	});
	receiver.listen(0, "127.0.0.1", async () => {
		const request = http.request({
			port: receiver.address().port,
			host: "127.0.0.1",
			method: "POST",
			agent: false,
		});
		request.on("response", (response) => response.resume());
		console.log(`ended request: ${await writeEnded(request)}`);
	});
}
