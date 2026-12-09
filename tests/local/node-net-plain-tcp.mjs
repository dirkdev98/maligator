import { createConnection, createServer } from "node:net";

// Plain TCP only: a production build links the runtime archive without TLS.
const server = createServer((socket) => socket.end("pong"));
server.listen(0, "127.0.0.1", () => {
	const client = createConnection(server.address().port, "127.0.0.1");
	let reply = "";
	client.setEncoding("utf8");
	client.on("data", (chunk) => {
		reply += chunk;
	});
	client.on("end", () => {
		console.log(reply);
		server.close();
	});
});
