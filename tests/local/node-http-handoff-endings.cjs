// How a program ends once a connection left HTTP. Each scenario makes one transfer, closes it
// and prints what it saw as the process exits; a loop that something keeps alive says so.
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { setTimeout: later } = require("node:timers/promises");

const { HTTP_CASE: scenario, HTTP_KIND: kind, HTTP_TLS, HTTP_PORT } = process.env;
const secure = HTTP_TLS === "1";
const protocol = secure ? https : http;
const fixtures = `${process.cwd()}/tests/fixtures/tls`;
const grant =
	kind === "connect"
		? "HTTP/1.1 200 Connection established\r\n\r\n"
		: "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lines\r\n\r\n";

// Which of several independent closes comes first is not what these check.
const seen = [];
process.on("exit", () => console.log(seen.sort().join("\n")));
process.on("uncaughtException", (error) => seen.push(`uncaught ${error.code}`));
setTimeout(() => {
	seen.push("still alive");
	process.exit();
}, 10_000).unref();

const watch = (name, emitter) => emitter.on("close", () => seen.push(`${name} closed`));

async function serve(listener) {
	const server = protocol.createServer(
		{
			cert: readFileSync(`${fixtures}/localhost-server-cert.pem`),
			key: readFileSync(`${fixtures}/localhost-server-key.pem`),
		},
		(request, response) => response.end("ordinary"),
	);
	server.on(kind, (request, socket, head) => {
		watch("server socket", socket);
		listener(socket, head);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server;
}

function request(port, options) {
	const outgoing = protocol.request({
		port,
		host: "127.0.0.1",
		servername: "localhost",
		ca: readFileSync(`${fixtures}/localhost-cert.pem`),
		...(kind === "connect"
			? {
					method: "CONNECT",
					path: "example.test:443",
					headers: { Host: "example.test:443", Connection: "keep-alive" },
				}
			: { headers: { Connection: "Upgrade", Upgrade: "lines" } }),
		...options,
	});
	outgoing.end();
	return outgoing;
}

async function transferred(port, options) {
	const [, socket] = await once(request(port, options), kind);
	watch("client socket", socket);
	return socket;
}

/** One transfer to an in-process server, whose listener is `onServer`. */
async function transfer(onServer, onClient) {
	const server = await serve((socket) => {
		socket.write(grant);
		onServer(socket);
	});
	const socket = await transferred(server.address().port);
	const closed = once(socket, "close");
	onClient(socket);
	await closed;
	server.close();
}

const nothing = () => {};
const scenarios = {
	async tunnel() {
		const upstream = net.createServer((socket) => {
			socket.on("data", (line) => socket.end(`bye ${line}`));
		});
		upstream.listen(0, "127.0.0.1");
		await once(upstream, "listening");
		const server = await serve((socket, head) => {
			const onward = net.connect(upstream.address().port, "127.0.0.1", () => {
				socket.write(grant);
				onward.write(head);
				onward.pipe(socket).pipe(onward);
			});
			watch("onward socket", onward);
		});
		const socket = await transferred(server.address().port);
		socket.on("data", (text) => seen.push(`received ${text}`));
		socket.write("hello");
		await once(socket, "close");
		server.close();
		upstream.close();
	},
	clientDestroys: () =>
		transfer(
			(socket) => socket.resume(),
			(socket) => setTimeout(() => socket.destroy(), 10),
		),
	/** An HTTP server's sockets stay open for the listener to end; an HTTPS server's do not. */
	clientEnds: () =>
		transfer(
			(socket) => {
				seen.push(`half open ${socket.allowHalfOpen}`);
				socket.resume();
				if (socket.allowHalfOpen) socket.on("end", () => socket.end());
			},
			(socket) => {
				socket.resume();
				socket.end();
			},
		),
	/** The listener has no `error` handler, as a library that refuses and forgets. */
	async refused() {
		const server = await serve((socket) =>
			socket.end(
				"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
			),
		);
		const outgoing = request(server.address().port);
		outgoing.on("error", nothing);
		const answer = (response) => {
			seen.push(`refused ${response.statusCode}`);
			outgoing.destroy();
			outgoing.socket.destroy();
		};
		outgoing.on("response", answer);
		outgoing.on("connect", answer);
		await once(outgoing, "close");
		await later(20);
		server.close();
	},
	/** The peer lives in the test's process and never closes the connection. */
	async unreferenced() {
		const outgoing = request(HTTP_PORT);
		outgoing.on("socket", (socket) => socket.unref());
		const working = setTimeout(nothing, 20_000);
		await once(outgoing, kind);
		seen.push("transferred");
		clearTimeout(working);
	},
	async counters() {
		const agent = new protocol.Agent({ keepAlive: true, maxSockets: 1 });
		let accepted;
		const server = await serve((socket) => {
			accepted = socket;
			seen.push(`server starts at ${socket.bytesWritten > 0}`);
			socket.write(grant);
			socket.on("data", (text) => socket.write(`echo ${text}`));
		});
		const { port } = server.address();
		const [response] = await once(
			request(port, { agent, method: "GET", path: "/", headers: {} }),
			"response",
		);
		response.resume();
		await once(response, "close");
		const socket = await transferred(port, { agent });
		socket.write("hello");
		await once(socket, "data");
		seen.push(`client sent ${socket.bytesWritten}, server read ${accepted.bytesRead}`);
		seen.push(`client read all ${socket.bytesRead === accepted.bytesWritten}`);
		accepted.destroy();
		await once(socket.resume(), "close");
		agent.destroy();
		server.close();
	},
};
void scenarios[scenario]();
