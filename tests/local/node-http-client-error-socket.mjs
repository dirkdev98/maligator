import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

// A 'clientError' listener owns the socket. Its end() callback and 'finish' wait for
// the answer to flush, and a socket it leaves unanswered is reported once more at the
// deadline and then stays open until the peer ends.
let ignore = false;
let socketClosed;
const server = createServer(
	{ headersTimeout: 400, requestTimeout: 800, connectionsCheckingInterval: 100 },
	(_request, response) => response.end("ok"),
);
server.on("clientError", (error, socket) => {
	console.log("clientError", error.code);
	if (error.code !== "ERR_HTTP_REQUEST_TIMEOUT")
		socketClosed = new Promise((resolve) => socket.on("close", resolve));
	if (ignore) return;
	socket.on("finish", () => console.log("finish", socket.writableFinished));
	socket.write("HTTP/1.1 400 Custom\r\n", (error) =>
		console.log("write callback", error ?? null),
	);
	socket.end("Connection: close\r\n\r\n", (error) =>
		console.log("end callback", error ?? null),
	);
	console.log(
		"after end",
		socket.writable,
		socket.writableEnded,
		socket.writableFinished,
	);
	process.nextTick(() => console.log("next tick", socket.writableFinished));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const exchange = (endAfter) =>
	new Promise((resolve) => {
		const socket = connect(server.address().port, "127.0.0.1", () =>
			socket.write("GET / HTTP/1.1\r\nBad Header: x\r\n\r\n"),
		);
		const started = Date.now();
		let text = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk) => (text += chunk));
		socket.on("error", (error) => (text += `<${error.code}>`));
		socket.on("close", () => resolve({ text, open: Date.now() - started }));
		if (endAfter !== undefined) setTimeout(() => socket.end(), endAfter);
	});

console.log("answered");
console.log("client got", JSON.stringify((await exchange()).text));
console.log("server socket closed, hadError", await socketClosed);
ignore = true;
console.log("ignored");
const ignored = await exchange(1200);
console.log(
	"client got",
	JSON.stringify(ignored.text),
	ignored.open >= 1100 ? "after it ended" : "early",
);
console.log("server socket closed, hadError", await socketClosed);
server.close();

// The listener's socket behaves as Node's net.Socket: a write's callback waits for the
// peer to take its bytes, end() half-closes, and the peer's end reaches the socket as
// 'end' before its 'close'. The two sides log apart where only timing orders them.
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const answer = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n";
const serverLog = [];
let respond;
const halfClosing = createServer(() => serverLog.push("request"));
halfClosing.on("clientError", (error, socket) => {
	serverLog.push(`clientError ${error.code}`);
	socket.on("end", () => serverLog.push("end"));
	socket.on("finish", () => serverLog.push("finish"));
	socket.on("close", (hadError) => serverLog.push(`close ${hadError}`));
	respond(socket);
});
await new Promise((resolve) => halfClosing.listen(0, "127.0.0.1", resolve));

async function halfClose(name, onClientError, client) {
	serverLog.length = 0;
	respond = onClientError;
	const clientLog = [];
	const socket = connect({
		port: halfClosing.address().port,
		host: "127.0.0.1",
		allowHalfOpen: true,
	});
	socket.on("error", (error) => clientLog.push(`error ${error.code}`));
	await once(socket, "connect");
	await client(socket, clientLog);
	await delay(100);
	console.log(`${name} server: ${serverLog.join(" | ")}`);
	console.log(`${name} client: ${clientLog.join(" | ")}`);
}

const received = (socket) => {
	let length = 0;
	socket.on("data", (chunk) => (length += chunk.length));
	return () => length;
};

const large = "x".repeat(32 * 1024 * 1024);
await halfClose(
	"large answer",
	(socket) => {
		socket.write(answer + large, () => serverLog.push("write callback"));
		socket.end(() => serverLog.push("end callback"));
	},
	async (socket, clientLog) => {
		socket.write("BAD\r\n\r\n");
		await delay(200);
		serverLog.push("client reads");
		const length = received(socket);
		await once(socket, "end");
		clientLog.push(
			`end after ${length() === answer.length + large.length ? "everything" : length()}`,
		);
		socket.end();
		await once(socket, "close");
	},
);
await halfClose(
	"peer ends later",
	(socket) => socket.end(answer),
	async (socket, clientLog) => {
		socket.write("BAD\r\n\r\n");
		const length = received(socket);
		await once(socket, "end");
		clientLog.push(`end after ${length()}`);
		await delay(50);
		socket.end();
		await once(socket, "close");
		clientLog.push("close");
	},
);
await halfClose(
	"peer ends with the request",
	(socket) => socket.end(answer, () => serverLog.push("end callback")),
	async (socket, clientLog) => {
		const length = received(socket);
		socket.end("BAD\r\n\r\n");
		await once(socket, "close");
		clientLog.push(`close after ${length()}`);
	},
);
await halfClose(
	"peer ends before end()",
	(socket) => socket.write(answer, () => serverLog.push("write callback")),
	async (socket, clientLog) => {
		const length = received(socket);
		socket.write("BAD\r\n\r\n");
		await delay(50);
		socket.end();
		await once(socket, "close");
		clientLog.push(`close after ${length()}`);
	},
);
halfClosing.close();
