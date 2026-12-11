import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

// The handler answers at once, so the peer ends after its response went out: on an idle
// keep-alive connection, or inside a request body the handler never read.
const server = createServer((request, response) => {
	request.socket.on("end", () => console.log("socket end"));
	request.socket.on("close", () => console.log("socket close"));
	response.end("done");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

const requests = {
	idle: "GET / HTTP/1.1\r\nHost: x\r\n\r\n",
	"unfinished body": `POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\n${"y".repeat(20000)}`,
};
const socket = connect(server.address().port, "127.0.0.1");
await once(socket, "connect");
socket.on("error", () => {});
socket.write(requests[process.env.MAL_TEST_HTTP_SOCKET_END_CASE]);
await once(socket, "data");
socket.end();
await once(socket, "close");
server.close();
