import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

// After a parse error, Node's socket keeps its failed parser: every later chunk the peer
// sends is reported as another 'clientError' and then reaches the socket's 'data'
// listeners, whether the first listener left the socket open or answered and ended it.
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
for (const chunk of [
	"BAD\r\n\r\n",
	"GET / HTTP/1.1\r\nBad Header: x\r\n\r\n",
	"GET / HTTP/1.1\r\nHost: x\r\n\r\n",
]) {
	socket.write(chunk);
	await delay(100);
}
socket.end();
await delay(100);
socket.destroy();
server.close();
