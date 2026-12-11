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
