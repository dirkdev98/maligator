const http = require("node:http");
const net = require("node:net");
const stream = require("node:stream");

let failures = 0;
// Larger than a loopback socket's kernel buffers on macOS and Linux, so one write cannot complete synchronously.
const LARGE_BODY = 16 * 1024 * 1024;

function check(condition, name) {
	if (!condition) {
		failures++;
		console.log("FAIL: " + name);
	}
}

function finish() {
	if (failures !== 0) throw new Error("node:net failures: " + failures);
	console.log("NODE NET PASS");
}

check(net.isIP("127.0.0.1") === 4, "IPv4 detection");
check(net.isIP("::1") === 6, "IPv6 detection");
check(net.isIP("localhost") === 0, "hostname is not an IP");
check(net.isIP(123) === 0, "non-string is not an IP");

const server = http.createServer((request, response) => {
	const chunks = [];
	request.on("data", (chunk) => chunks.push(chunk));
	request.on("end", () => {
		const body = Buffer.concat(chunks);
		check(request.method === "POST", "request method");
		response.setHeader("Connection", "close");
		if (request.url === "/socket") {
			check(body.toString("utf8") === "request-body", "request body");
			response.end("socket-response");
			return;
		}
		if (request.url === "/large") {
			check(body.length === LARGE_BODY, "large request body");
			response.end("b".repeat(200000));
			return;
		}
		check(false, "request path");
		response.end("unexpected");
	});
});

server.listen(0, "127.0.0.1", () => {
	const port = server.address().port;
	const socket = new net.Socket();
	const chunks = [];
	const events = [];
	let writeCallbacks = 0;
	let writeCallbackArgument;
	let ended = false;

	check(socket instanceof net.Socket, "Socket instance");
	check(socket instanceof stream.Duplex, "Duplex instance");
	check(socket.connecting === false, "initial connecting");
	check(socket.pending === true, "initial pending");
	check(socket.readyState === "open", "initial ready state");

	socket.on("connect", () => {
		events.push("connect");
		check(socket.connecting === false, "connected connecting");
		check(socket.pending === false, "connected pending");
		check(socket.readyState === "open", "connected ready state");
		check(socket.setNoDelay() === socket, "setNoDelay return");
		check(socket.setKeepAlive(true, 1000) === socket, "setKeepAlive return");
		const request =
			"POST /socket HTTP/1.1\r\n" +
			"Host: 127.0.0.1\r\n" +
			"Content-Length: 12\r\n" +
			"Connection: close\r\n\r\n" +
			"request-body";
		check(
			socket.write(Buffer.from(request), (error) => {
				writeCallbacks++;
				writeCallbackArgument = error;
				events.push("write");
			}) === true,
			"write return",
		);
		process.nextTick(() => events.push("tick"));
	});
	socket.on("data", (chunk) => {
		check(Buffer.isBuffer(chunk), "data is Buffer");
		chunks.push(chunk);
		if (!ended) {
			ended = true;
			check(socket.end() === socket, "end return");
			check(socket.readyState === "readOnly", "ended ready state");
		}
	});
	socket.on("end", () => events.push("end"));
	socket.on("error", (error) => {
		console.log("FAIL: unexpected socket error " + error.message);
		failures++;
	});
	socket.on("close", (hadError) => {
		events.push("close");
		const response = Buffer.concat(chunks).toString("utf8");
		check(
			response.includes("HTTP/1.1 200 OK"),
			"response status: " + JSON.stringify(response),
		);
		check(
			response.endsWith("socket-response"),
			"response body: " + JSON.stringify(response),
		);
		check(writeCallbacks === 1, "write callback count");
		check(writeCallbackArgument === null, "write callback gets null");
		check(
			events.indexOf("write") === events.indexOf("tick") - 1,
			"a write the kernel takes calls back on the next tick: " + events.join(),
		);
		check(events[0] === "connect", "connect event first");
		check(events.includes("end"), "end event: " + events.join(","));
		check(events[events.length - 1] === "close", "close event last");
		check(hadError === false, "normal close hadError");
		check(socket.destroyed === true, "normal close destroyed");
		check(socket.readyState === "closed", "closed ready state");
		runLarge(port);
	});
	check(socket.connect(port, "127.0.0.1") === socket, "connect return");
});

function runLarge(port) {
	const socket = net.createConnection(port, "localhost");
	const chunks = [];
	let drained = 0;
	let writeCallbacks = 0;
	let dataEvents = 0;
	let resumed = false;
	socket.on("connect", () => {
		const header =
			"POST /large HTTP/1.1\r\n" +
			"Host: localhost\r\n" +
			`Content-Length: ${LARGE_BODY}\r\n` +
			"Connection: close\r\n\r\n";
		check(socket.write(header), "large header write return");
		check(
			socket.write(Buffer.alloc(LARGE_BODY, 0x61), () => writeCallbacks++) === false,
			"large body applies backpressure",
		);
		check(socket.writableLength >= LARGE_BODY, "queued body counts in writableLength");
		check(
			socket._writableState.length === socket.writableLength &&
				socket._writableState.needDrain === true,
			"writable state mirrors the queue",
		);
		check(
			socket.bufferSize === socket.writableLength,
			"bufferSize aliases writableLength",
		);
	});
	socket.on("drain", () => {
		drained++;
		check(
			socket.writableLength === 0 && socket.bufferSize === 0,
			"drain empties the queue",
		);
		check(socket._writableState.needDrain === false, "drain clears needDrain");
	});
	socket.on("data", (chunk) => {
		dataEvents++;
		chunks.push(chunk);
		if (!resumed) {
			check(socket.pause() === socket, "pause return");
			setTimeout(() => {
				resumed = true;
				check(socket.resume() === socket, "resume return");
			}, 5);
		}
	});
	socket.on("error", (error) => {
		console.log("FAIL: unexpected large socket error " + error.message);
		failures++;
	});
	socket.on("close", (hadError) => {
		const response = Buffer.concat(chunks).toString("utf8");
		check(response.includes("HTTP/1.1 200 OK"), "large response status");
		check(response.endsWith("b".repeat(200000)), "large response body");
		check(writeCallbacks === 1, "large write callback count");
		check(drained === 1, "one drain once the write completes");
		check(dataEvents > 1, "paused response resumes across read turns");
		check(resumed, "resume timer ran");
		check(hadError === false, "large close hadError");
		check(socket.bufferSize === undefined, "bufferSize ends with the handle");
		runCancellation(port);
	});
}

function runCancellation(port) {
	const expected = new Error("cancelled");
	const events = [];
	const socket = net.createConnection(port, "127.0.0.1");
	check(socket instanceof net.Socket, "createConnection return");
	socket.on("connect", () => check(false, "cancelled connect event"));
	socket.on("error", (error) => {
		check(error === expected, "cancellation error identity");
		events.push("error");
	});
	socket.on("close", (hadError) => {
		events.push("close");
		check(events.join(",") === "error,close", "cancellation event order");
		check(hadError === true, "cancellation hadError");
		server.close(() => runReset(port));
	});
	check(socket.destroy(expected) === socket, "destroy return");
	check(socket.destroyed === true, "destroy immediate state");
}

function runReset(refusedPort) {
	const peerErrors = [];
	const peer = net.createServer((socket) => {
		socket.on("error", (error) => peerErrors.push(error.code));
		socket.resume();
	});
	peer.listen(0, "127.0.0.1", () => {
		const port = peer.address().port;
		const connected = net.connect(port, "127.0.0.1", () => {
			check(connected.resetAndDestroy() === connected, "resetAndDestroy return");
			check(connected.destroyed, "resetAndDestroy destroys at once");
		});
		connected.on("error", (error) => check(false, "reset socket error " + error.code));
		connected.on("close", (hadError) => {
			check(hadError === false, "reset close hadError");
			runConnectingReset(port);
		});
	});

	function runConnectingReset(port) {
		const events = [];
		const connecting = net.connect(port, "127.0.0.1");
		connecting.on("connect", () => events.push("connect"));
		connecting.on("error", (error) => events.push("error:" + error.code));
		connecting.on("close", (hadError) => {
			events.push("close:" + hadError);
			check(events.join(",") === "connect,close:false", "connecting reset events");
			runUnconnectedReset();
		});
		check(
			connecting.resetAndDestroy() === connecting,
			"connecting resetAndDestroy return",
		);
		check(!connecting.destroyed, "connecting reset waits for the connection");
	}

	function runUnconnectedReset() {
		const events = [];
		const unconnected = new net.Socket();
		unconnected.on("error", (error) => events.push("error:" + error.code));
		unconnected.on("close", () => {
			events.push("close");
			check(
				events.join(",") === "error:ERR_SOCKET_CLOSED,close",
				"unconnected reset events: " + events.join(","),
			);
			awaitPeerResets(0);
		});
		check(
			unconnected.resetAndDestroy() === unconnected,
			"unconnected resetAndDestroy return",
		);
	}

	function awaitPeerResets(attempt) {
		if (peerErrors.length < 2 && attempt < 100) {
			setTimeout(() => awaitPeerResets(attempt + 1), 10);
			return;
		}
		check(
			peerErrors.join(",") === "ECONNRESET,ECONNRESET",
			"peer sees resets: " + peerErrors.join(","),
		);
		peer.close(() => runRefused(refusedPort));
	}
}

function runRefused(port) {
	const events = [];
	const socket = net.connect(port, "127.0.0.1");
	socket.on("connect", () => check(false, "refused connect event"));
	socket.on("error", (error) => {
		check(error instanceof Error, "refused Error instance");
		check(error.code === "ECONNREFUSED", "refused error code");
		events.push("error");
	});
	socket.on("close", (hadError) => {
		events.push("close");
		check(events.join(",") === "error,close", "refused event order");
		check(hadError === true, "refused hadError");
		finish();
	});
}
