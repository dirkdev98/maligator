import http from "node:http";
import net from "node:net";

// Fixture for tests/native/node-http-socket-close.test.ts: a server socket carries its
// server's high-water marks and emits 'close' once when its connection closes, after the
// response's events, with hadError for a peer reset, and before the server's 'close'.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const events = [];
const watched = new WeakSet();

function watch(socket) {
	if (watched.has(socket)) return;
	watched.add(socket);
	socket.on("close", (hadError) =>
		events.push(`socket close hadError=${hadError} destroyed=${socket.destroyed}`),
	);
}

const server = http.createServer((req, res) => {
	watch(req.socket);
	events.push(
		`${req.url} marks ${req.socket.readableHighWaterMark} ${req.socket.writableHighWaterMark}`,
	);
	res.on("finish", () => events.push(`${req.url} response finish`));
	res.on("close", () => events.push(`${req.url} response close`));
	if (req.url === "/hold") return res.write("partial");
	if (req.url === "/destroy") {
		res.write("partial");
		return setTimeout(() => req.socket.destroy(), 20);
	}
	if (req.url === "/close") res.setHeader("connection", "close");
	res.end("done");
});
server.on("close", () => events.push("server close"));

/** Opens a raw connection, sends `path` and lets `act` decide how it ends. */
async function scenario(name, path, act) {
	events.length = 0;
	await new Promise((resolve) => {
		const client = net.connect(server.address().port, "127.0.0.1", () =>
			client.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`),
		);
		client.once("data", () => act(client, resolve));
		client.on("close", resolve);
	});
	await delay(100);
	console.log(`${name}: ${events.join(" | ")}`);
}

server.listen(0, "127.0.0.1", async () => {
	await scenario("reset mid-response", "/hold", (client) => client.resetAndDestroy());
	await scenario("end mid-response", "/hold", (client) => client.end());
	await scenario("destroyed by the application", "/destroy", () => {});
	await scenario("idle connection ended by the client", "/idle", async (client) => {
		await delay(50);
		client.end();
	});
	await scenario("response with Connection: close", "/close", (client) =>
		client.resume(),
	);
	events.length = 0;
	const idle = net.connect(server.address().port, "127.0.0.1", () =>
		idle.write("GET /last HTTP/1.1\r\nHost: x\r\n\r\n"),
	);
	idle.once("data", () => server.close());
	idle.on("close", async () => {
		await delay(100);
		console.log(`server closed with an idle connection: ${events.join(" | ")}`);
	});
});

const marked = http.createServer({ highWaterMark: 1024 }, (req, res) => {
	console.log(
		"server highWaterMark option",
		req.socket.readableHighWaterMark,
		req.socket.writableHighWaterMark,
	);
	res.end();
	marked.close();
});
marked.listen(0, "127.0.0.1", () => {
	http.get({ port: marked.address().port, host: "127.0.0.1", agent: false }, (res) =>
		res.resume(),
	);
});
