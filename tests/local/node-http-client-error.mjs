import { createServer } from "node:http";
import { connect } from "node:net";

// A clientError listener owns the socket: the server writes nothing of its own. A peer
// that ends mid-request is a parse error too.
const server = createServer(
	{ headersTimeout: 400, requestTimeout: 800, connectionsCheckingInterval: 100 },
	(request, response) => {
		request.resume();
		request.on("end", () => response.end("ok"));
	},
);
server.on("clientError", (error, socket) => {
	console.log(
		JSON.stringify({
			message: error.message,
			code: error.code,
			reason: error.reason,
			keys: Object.keys(error),
			writable: socket.writable,
			destroyed: socket.destroyed,
		}),
	);
	if (error.rawPacket !== undefined) {
		// A header overflow's packet is the read that overflowed, which depends on where
		// the transport split the input.
		const whole = error.code !== "HPE_HEADER_OVERFLOW";
		console.log(
			"raw packet",
			Buffer.isBuffer(error.rawPacket),
			whole ? JSON.stringify(error.rawPacket.toString("latin1")) : "",
			whole ? error.bytesParsed : typeof error.bytesParsed,
		);
	}
	// Ending a timed-out socket would let Node report the unfinished request again.
	if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") socket.destroy();
	else socket.end("HTTP/1.1 400 Custom\r\nConnection: close\r\n\r\n");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const exchange = (payload, end = false) =>
	new Promise((resolve) => {
		const socket = connect(server.address().port, "127.0.0.1", () => {
			socket.write(payload);
			if (end) socket.end();
		});
		let text = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk) => (text += chunk));
		socket.on("error", (error) => (text += `<${error.code}>`));
		socket.on("close", () => resolve(text));
	});

const cases = [
	["invalid header token", "GET / HTTP/1.1\r\nBad Header: x\r\n\r\n"],
	["header overflow", `GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(17000)}\r\n\r\n`],
	["unfinished head", "GET / HTTP/1.1\r\nHost: x\r\n"],
	["peer ends mid-head", "GET / HTTP/1.1\r\nHost: x\r\n", true],
	[
		"peer ends mid-body",
		"POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nbody",
		true,
	],
];
for (const [name, payload, end] of cases) {
	console.log(name);
	console.log("client got", JSON.stringify(await exchange(payload, end)));
}
server.close();
