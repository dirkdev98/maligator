import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

// Requests whose handlers don't read their bodies. Node's parser pushes a body into the
// request as it arrives up to the request's highWaterMark, so a small one completes
// unread and the connection still hears its peer.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let label = "";
let handle;
const server = createServer((request, response) => handle(label, request, response));
server.listen(0, "127.0.0.1");
await once(server, "listening");

async function completed(request) {
	for (let i = 0; i < 100 && !request.complete; i++) await wait(10);
	return request.complete;
}

async function exchange(name, raw, { end = false, settle = 300 } = {}) {
	label = name;
	const socket = connect(server.address().port, "127.0.0.1");
	await once(socket, "connect");
	let received = "";
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => (received += chunk));
	socket.on("error", () => undefined);
	socket.write(raw);
	if (end) socket.end();
	await Promise.race([once(socket, "close"), wait(settle)]);
	socket.destroy();
	const statuses = received.match(/HTTP\/1\.1 \d+/g) ?? [];
	console.log(name, "client got", JSON.stringify(statuses));
}

const post = (body, fields = "") =>
	`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n${fields}\r\n${body}`;

handle = async (tag, request, response) => {
	console.log(tag, "in handler", request.complete);
	console.log(tag, "unread", await completed(request), request.readableLength);
	request.on("data", () => undefined);
	request.on("end", () => response.end("done"));
};
await exchange("small", post("hello", "Connection: close\r\n"));
await exchange(
	"chunked",
	"POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
);

handle = (tag, request) => {
	console.log(tag, "in handler", request.complete);
	request.socket.on("end", () => console.log(tag, "socket end"));
	request.on("aborted", () => console.log(tag, "aborted"));
	request.on("close", () => console.log(tag, "request close", request.complete));
};
await exchange("peer end", post("hello"), { end: true });

handle = (tag, request, response) => {
	console.log(tag, request.method, "in handler", request.complete);
	response.end("done");
};
await exchange(
	"dumped",
	post("y".repeat(200000)) + "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
	{
		settle: 2000,
	},
);
server.close();
