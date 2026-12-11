import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";

const selection = process.env.HTTP_CLOSE_CASE;
const pausedRequest = selection === "paused request";
let closed = false;
let peer;
const server = createServer((incoming, response) => {
	if (!pausedRequest) {
		if (selection === "end before close") {
			response.on("finish", () => console.log("response finished"));
			response.end("ok");
			server.close(() => {
				closed = true;
				console.log("server closed");
			});
		} else {
			response.end("x".repeat(8 * 1024 * 1024));
		}
		return;
	}
	incoming.once("data", () => {
		incoming.pause();
		server.close(() => {
			closed = true;
			console.log("server closed");
		});
		setImmediate(() => {
			console.log("held open", !closed);
			incoming.once("end", () => response.end("ok"));
			incoming.resume();
			peer.end("last");
		}).unref();
	});
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
if (pausedRequest) {
	peer = connect(port, "127.0.0.1");
	peer.on("data", () => {});
	await once(peer, "connect");
	peer.unref();
	peer.write(
		"POST / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 8\r\n\r\npart",
	);
} else if (selection === "end before close") {
	const socket = connect(port, "127.0.0.1");
	let wire = "";
	socket.on("data", (chunk) => (wire += chunk.toString()));
	socket.on("close", () =>
		console.log("response body", wire.split("\r\n\r\n")[1] ?? null),
	);
	await once(socket, "connect");
	socket.end("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
} else {
	const outbound = request({ host: "127.0.0.1", port, agent: false }, (incoming) => {
		server.close(() => {
			closed = true;
			console.log(
				"server closed with the response unread",
				incoming.readableFlowing === null,
				!incoming.complete,
			);
			incoming.destroy();
		});
	});
	outbound.end();
}
process.once("beforeExit", () => console.log("before exit", closed));
