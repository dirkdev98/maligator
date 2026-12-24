// A socket that nobody reads, or that is paused, hears its peer's end once it holds no data.
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const net = require("node:net");
const tls = require("node:tls");
const { setTimeout: later } = require("node:timers/promises");

const fixtures = `${process.cwd()}/tests/fixtures/tls`;
const states = {
	paused: (socket) => socket.pause(),
	async pausedAfterReading(socket) {
		socket.resume();
		await later(5);
		socket.pause();
	},
	unread: () => {},
};

async function connected(secure) {
	const server = secure
		? tls.createServer({
				cert: readFileSync(`${fixtures}/localhost-server-cert.pem`),
				key: readFileSync(`${fixtures}/localhost-server-key.pem`),
			})
		: net.createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const accepted = once(server, secure ? "secureConnection" : "connection");
	const options = { port: server.address().port, host: "127.0.0.1" };
	const client = secure
		? tls.connect({
				...options,
				servername: "localhost",
				ca: readFileSync(`${fixtures}/localhost-cert.pem`),
			})
		: net.connect(options);
	const [[socket]] = await Promise.all([
		accepted,
		once(client, secure ? "secureConnect" : "connect"),
	]);
	server.close();
	return { server: socket, client };
}

void (async () => {
	for (const secure of [false, true])
		for (const side of ["server", "client"])
			for (const [name, enter] of Object.entries(states))
				for (const data of ["", "data"]) {
					const sockets = await connected(secure);
					const socket = sockets[side];
					const peer = sockets[side === "server" ? "client" : "server"];
					const events = [];
					socket.on("end", () => events.push("end")).on("error", () => {});
					peer.on("error", () => {});
					await enter(socket);
					peer.end(data);
					await later(60);
					console.log(
						secure ? "tls" : "net",
						side,
						name,
						data,
						events.join(),
						`held=${socket.readableLength} ended=${socket.readableEnded} paused=${socket.isPaused()}`,
					);
					socket.destroy();
					peer.destroy();
				}
})();
