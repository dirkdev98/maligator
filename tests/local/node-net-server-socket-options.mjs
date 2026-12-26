import assert from "node:assert/strict";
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

for (const name of [
	"noDelay",
	"keepAlive",
	"keepAliveInitialDelay",
	"allowHalfOpen",
	"pauseOnConnect",
]) {
	const faulty = createServer({ pauseOnConnect: true, keepAlive: true }, () => {
		assert.fail("A connection with a failed option was delivered");
	});
	const expected = new Error(`read ${name}`);
	Object.defineProperty(faulty, name, {
		get() {
			throw expected;
		},
	});
	faulty.listen(0, "127.0.0.1");
	await once(faulty, "listening");
	const drained = new Promise((resolve, reject) => {
		process.once("uncaughtException", (error) => {
			if (error !== expected) reject(error);
			faulty.close(resolve);
		});
	});
	const peer = connect(faulty.address().port, "127.0.0.1");
	const closed = new Promise((resolve) => peer.once("close", resolve));
	peer.on("error", () => {});
	peer.resume();
	await Promise.all([closed, drained]);
}
console.log("throwing options closed peers");
