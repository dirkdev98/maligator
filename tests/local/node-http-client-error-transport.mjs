import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect } from "node:net";
import { connect as connectTls } from "node:tls";

const name = process.env.HTTP_CLIENT_ERROR_TRANSPORT_CASE;
const tls = name === "tls half close";
const events = [];
const clientEvents = [];
const request = "BAD\r\n\r\n";
const answer = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n";
const server = tls
	? createTlsServer({
			key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
			cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
		})
	: createServer();

let serverSocketClosed;
server.on(tls ? "secureConnection" : "connection", (socket) => {
	serverSocketClosed = new Promise((resolve) => {
		socket.once("close", (hadError) => {
			events.push(`close ${hadError}`);
			resolve();
		});
	});
	if (name === "rejected data") {
		socket.on("data", (chunk) =>
			events.push(`early data ${JSON.stringify(chunk.toString())}`),
		);
	}
});
server.on("clientError", (error, socket) => {
	events.push(`clientError ${error.code}`);
	if (name === "queued write") {
		socket.write(answer, (failure) =>
			events.push(`small write ${failure?.code ?? "ok"}`),
		);
		socket.write("x".repeat(8 * 1024 * 1024), (failure) =>
			events.push(`large write ${failure?.code ?? "ok"}`),
		);
		socket.destroy();
	} else {
		if (name === "rejected data") {
			socket.on("data", (chunk) =>
				events.push(`late data ${JSON.stringify(chunk.toString())}`),
			);
		}
		socket.on("finish", () => events.push("finish"));
		socket.on("end", () => events.push("end"));
		socket.end(answer, (failure) => events.push(`end callback ${failure?.code ?? "ok"}`));
	}
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = { port: server.address().port, host: "127.0.0.1", allowHalfOpen: true };
const peer = tls
	? connectTls({ ...address, rejectUnauthorized: false })
	: connect(address);
const peerClosed = new Promise((resolve) => peer.once("close", resolve));
let length = 0;
peer.on("data", (chunk) => (length += chunk.length));
peer.on("end", () => {
	clientEvents.push(
		`end ${length === answer.length ? "after the answer" : "without a complete answer"}`,
	);
	if (tls) clientEvents.push(`server still reading ${!events.includes("close false")}`);
	peer.end();
});
peer.on("error", (error) => clientEvents.push(`error ${error.code}`));
await once(peer, tls ? "secureConnect" : "connect");
peer.write(request);
await peerClosed;
await serverSocketClosed;
await new Promise((resolve) => server.close(resolve));
console.log(events.join(" | "));
console.log(clientEvents.join(" | "));
