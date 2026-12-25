import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";

// http.Server and https.Server emit 'connection' once per accepted TCP connection,
// ahead of the TLS handshake and the requests on it, with the connection's socket. A request
// can tune that socket, as handlers of server-sent events do.

const tls = (name) => readFileSync(`tests/fixtures/tls/${name}`);
const credentials = {
	cert: tls("localhost-server-cert.pem"),
	key: tls("localhost-server-key.pem"),
};
const ca = tls("localhost-cert.pem");

async function exercise(name, server, request, options) {
	const events = [];
	const sockets = new Set();
	server.on("connection", (socket) => {
		sockets.add(socket);
		events.push(`connection ${sockets.size} from ${socket.remoteAddress}`);
	});
	server.on("secureConnection", () => events.push("secureConnection"));
	server.on("request", (req, res) => {
		const peer = [...sockets].find(
			(socket) => socket.remotePort === req.socket.remotePort,
		);
		events.push(`request ${req.url} on connection ${[...sockets].indexOf(peer) + 1}`);
		const { socket } = req;
		events.push(
			`its socket: ${socket.server === server} ${socket.setNoDelay().setKeepAlive(true, 1000) === socket}`,
		);
		res.end("ok");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const get = (path, agent) =>
		new Promise((resolve, reject) => {
			request({ host: "127.0.0.1", port, path, agent, ...options }, (res) => {
				res.resume();
				res.on("end", resolve);
			})
				.on("error", reject)
				.end();
		});
	const agent = new (name === "https" ? https.Agent : http.Agent)({
		keepAlive: true,
		maxSockets: 1,
	});
	await get("/a", agent);
	await get("/b", agent);
	await get("/c", false);
	agent.destroy();
	// Destroying the tracked sockets releases connections a server close would wait for.
	for (const socket of sockets) socket.destroy();
	await new Promise((resolve) => server.close(resolve));
	console.log(`${name}:\n  ${events.join("\n  ")}`);
}

await exercise("http", http.createServer(), http.request, {});
await exercise("https", https.createServer(credentials), https.request, {
	ca,
	servername: "localhost",
});
