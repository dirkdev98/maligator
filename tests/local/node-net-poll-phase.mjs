import net from "node:net";

const ROUNDS = 3;
const server = net.createServer();
const accepted = [];
const rounds = [];
let clients;
let events = [];

// Both chunks reach the peer while the loop is busy, so its next poll finds both sockets
// readable at once.
function writeToBothSockets() {
	clients[0].write("a");
	clients[1].write("b");
	const until = performance.now() + 20;
	while (performance.now() < until);
}

function finishRound() {
	rounds.push(events.join(", "));
	events = [];
	if (rounds.length < ROUNDS) {
		setTimeout(writeToBothSockets, 1);
		return;
	}
	for (const round of rounds) console.log(round);
	for (const client of clients) client.destroy();
	server.close();
}

server.on("connection", (socket) => {
	accepted.push(socket);
	socket.on("data", (chunk) => {
		const name = chunk.toString();
		events.push(`data ${name}`);
		setImmediate(() => {
			events.push(`immediate ${name}`);
			if (events.length === 4) finishRound();
		});
	});
	if (accepted.length === 2) setTimeout(writeToBothSockets, 1);
});
server.listen(0, "127.0.0.1", () => {
	const { port } = server.address();
	clients = [net.connect(port, "127.0.0.1"), net.connect(port, "127.0.0.1")];
});
