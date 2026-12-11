import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

const get = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
const chunked =
	"POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n";
const invalidChunk = "not-a-chunk\r\n";
const scenarios = {
	pipeline: [get + "BAD\r\n\r\n", null],
	"default finished response": [get + "BAD\r\n\r\n", null],
	"default corked response": [get + "BAD\r\n\r\n", null],
	"same read": [chunked + invalidChunk, null],
	"later read": [chunked + "3\r\nabc\r\n", invalidChunk],
	"continue response": [chunked + "3\r\nabc\r\n", invalidChunk],
	"eof after response": [
		"POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8\r\n\r\npart",
		null,
	],
	"default eof after response": [
		"POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8\r\n\r\npart",
		null,
	],
	"default invalid body": [chunked + invalidChunk, null],
};
const name = process.env.HTTP_CLIENT_ERROR_CASE;
const [initial, remainder] = scenarios[name];
const events = [];
let serverSocketClosed;
let activeResponse;
const server = createServer((request, response) => {
	events.push("request");
	request.on("aborted", () => events.push("request aborted"));
	request.on("error", (error) => events.push(`request error ${error.code}`));
	request.on("close", () => events.push("request close"));
	request.on("data", (chunk) => events.push(`body ${chunk}`));
	if (name === "same read") {
		request.socket.on("data", () => events.push("data listener added during request"));
	}
	response.on("finish", () => events.push("response finish"));
	response.on("close", () => events.push("response close"));
	response.sendDate = false;
	if (name.includes("eof")) response.end("ok");
	else if (name === "default finished response") response.end("ok");
	else if (name === "default corked response") response.write("started");
	else if (name === "later read" || name === "continue response") {
		activeResponse = response;
		response.write("started");
	} else if (name === "default invalid body") {
		response.writeHead(202);
		request.socket.once("close", () => events.push("request-side socket close"));
	} else if (name === "pipeline") {
		setImmediate(() => {
			events.push("write response");
			response.end("ok");
		});
	}
});

server.on("connection", (socket) => {
	serverSocketClosed = new Promise((resolve) => {
		socket.once("close", (hadError) => {
			events.push(`socket close ${hadError}`);
			resolve();
		});
	});
	socket.on("error", (error) => events.push(`socket error ${error.code}`));
});

if (!name.startsWith("default")) {
	server.on("clientError", (error, socket) => {
		events.push(`clientError ${error.code}`);
		if (name === "pipeline") return;
		if (name === "continue response") {
			activeResponse.end("finished");
			return;
		}
		if (name.includes("eof"))
			socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
		else socket.destroy();
	});
}
server.listen(0, "127.0.0.1");
await once(server, "listening");
const client = connect(server.address().port, "127.0.0.1");
let wire = "";
let sentRemainder = false;
const clientClosed = new Promise((resolve) => client.on("close", resolve));
client.on("error", (error) => events.push(`peer error ${error.code}`));
client.on("data", (chunk) => {
	wire += chunk.toString("latin1");
	if (name === "continue response" && wire.endsWith("0\r\n\r\n")) client.destroy();
	if (sentRemainder || !wire.includes("\r\n\r\n")) return;
	sentRemainder = true;
	if (remainder !== null) client.write(remainder);
	if (name.includes("eof")) client.end();
	if (name === "pipeline") client.destroy();
});
await once(client, "connect");
client.write(initial);
await clientClosed;
await serverSocketClosed;
await new Promise((resolve) => server.close(resolve));
console.log(events.join(" | "));
console.log(JSON.stringify(wire));
