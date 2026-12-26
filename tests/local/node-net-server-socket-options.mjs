import { once } from "node:events";
import { connect, createServer } from "node:net";

const server = createServer({
	noDelay: true,
	keepAlive: true,
	keepAliveInitialDelay: 19_500,
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const accepted = new Promise((resolve) => {
	server.once("connection", (socket) => {
		const option = (index) => globalThis.readSocketOption(socket.localPort, index);
		console.log("accepted", option(0), option(1), option(2));
		socket.setNoDelay(false);
		socket.setKeepAlive(false);
		console.log("overridden", option(0), option(1));
		resolve(socket);
	});
});
const client = connect(server.address().port, "127.0.0.1");
const socket = await accepted;
client.destroy();
socket.destroy();
await new Promise((resolve) => server.close(resolve));
