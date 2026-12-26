import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

// After a parse error, Node's socket keeps its failed parser: every later chunk the peer
// sends is reported as another 'clientError' and then reaches the socket's 'data'
// listeners, whether the first listener left the socket open or answered and ended it.
const { promise: firstError, resolve: parsed } = Promise.withResolvers();
const answers = process.env.MAL_TEST_HTTP_CLIENT_ERROR_INPUT_CASE === "answered";
let errors = 0;
const server = createServer(() => console.log("request"));
server.on("clientError", (error, socket) => {
	errors++;
	console.log(
		"clientError",
		errors,
		error.code,
		JSON.stringify(error.rawPacket.toString("latin1")),
	);
	if (errors > 1) return;
	socket.on("data", (chunk) =>
		console.log("data", JSON.stringify(chunk.toString("latin1"))),
	);
	socket.on("end", () => console.log("end"));
	socket.on("close", () => console.log("close"));
	if (answers) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
	parsed(socket);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

const socket = connect({
	port: server.address().port,
	host: "127.0.0.1",
	allowHalfOpen: true,
});
await once(socket, "connect");
socket.on("error", () => {});
socket.resume();
let accepted;
const deadline = setTimeout(() => {
	socket.destroy();
	accepted?.destroy();
	server.close();
	throw new Error("Timed out waiting for HTTP clientError or socket events");
}, 25_000);
try {
	socket.write("BAD\r\n\r\n");
	accepted = await firstError;
	for (const chunk of [
		"GET / HTTP/1.1\r\nBad Header: x\r\n\r\n",
		"GET / HTTP/1.1\r\nHost: x\r\n\r\n",
	]) {
		const data = once(accepted, "data");
		socket.write(chunk);
		await data;
	}
	const end = once(accepted, "end");
	const close = once(accepted, "close");
	socket.end();
	await end;
	socket.destroy();
	await close;
} finally {
	clearTimeout(deadline);
	accepted?.destroy();
	socket.destroy();
	server.close();
}
