import { createServer as createHttpServer, request } from "node:http";
import { connect, createServer as createNetServer } from "node:net";

const later = (action) => setTimeout(action, 10);
const handlers = {
	"/chunked": (response) => {
		response.setHeader("Transfer-Encoding", "chunked");
		response.write("ab");
		later(() => response.end("c"));
	},
	"/in-place": (response) => {
		response.setHeader("X-A", "1");
		response.setHeader("transfer-encoding", "chunked");
		response.setHeader("X-B", "2");
		response.end("abc");
	},
	"/other-coding": (response) => {
		response.setHeader("Transfer-Encoding", "gzip");
		response.write("ab");
		later(() => response.end("c"));
	},
	"/listed-coding": (response) => {
		response.writeHead(200, { "Transfer-Encoding": "gzip, chunked" });
		response.end("abc");
	},
	"/with-length": (response) => {
		response.writeHead(200, { "Transfer-Encoding": "chunked", "Content-Length": "3" });
		response.end("abc");
	},
	"/empty": (response) => {
		response.setHeader("Transfer-Encoding", "chunked");
		response.end();
	},
};
const server = createHttpServer((incoming, response) => handlers[incoming.url](response));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const exchange = (line) =>
	new Promise((resolve) => {
		const socket = connect(server.address().port, "127.0.0.1", () => {
			socket.write(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`);
		});
		let received = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk) => {
			received += chunk;
		});
		socket.on("end", () => {
			console.log(
				"response",
				line,
				JSON.stringify(received.replace(/Date: [^\r]*\r\n/, "")),
			);
			resolve();
		});
	});
for (const path of Object.keys(handlers)) await exchange(`GET ${path} HTTP/1.1`);
await exchange("HEAD /chunked HTTP/1.1");
await exchange("GET /chunked HTTP/1.0");
server.close();

// The raw peer answers once a request head arrives and reports every byte the
// connection carried when the client closes it.
let report;
const peer = createNetServer((socket) => {
	let received = "";
	let answered = false;
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => {
		received += chunk;
		if (answered || !received.includes("\r\n\r\n")) return;
		answered = true;
		socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
	});
	socket.on("close", () => report(received.replace(/Host: [^\r]*\r\n/, "")));
});
await new Promise((resolve) => peer.listen(0, "127.0.0.1", resolve));
const send = (label, method, headers, act) =>
	new Promise((resolve) => {
		report = (wire) => {
			console.log("request", label, JSON.stringify(wire));
			resolve();
		};
		const outgoing = request({
			port: peer.address().port,
			host: "127.0.0.1",
			method,
			headers,
			agent: false,
		});
		outgoing.on("response", (response) => response.resume());
		act(outgoing);
	});
const writeThenEnd = (outgoing) => {
	outgoing.write("ab");
	outgoing.end("c");
};
await send("chunked", "POST", { "Transfer-Encoding": "chunked" }, writeThenEnd);
await send("chunked GET", "GET", { "transfer-encoding": "chunked" }, writeThenEnd);
await send(
	"listed coding in place",
	"POST",
	{ "X-A": "1", "Transfer-Encoding": "gzip, chunked", "X-B": "2" },
	writeThenEnd,
);
await send("other coding", "POST", { "Transfer-Encoding": "gzip" }, writeThenEnd);
await send(
	"with length",
	"POST",
	{ "Transfer-Encoding": "chunked", "Content-Length": "3" },
	(outgoing) => outgoing.end("abc"),
);
await send("end with data", "POST", { "Transfer-Encoding": "chunked" }, (outgoing) =>
	outgoing.end("abc"),
);
peer.close();
