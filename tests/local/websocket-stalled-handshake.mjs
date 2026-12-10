import { createServer } from "node:net";

// Accepts the connection and never answers, not even a TLS handshake.
const sockets = [];
const server = createServer((socket) => sockets.push(socket));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const started = performance.now();
const ws = new WebSocket(`wss://127.0.0.1:${server.address().port}/`);
ws.onopen = () => console.log("open");
ws.onerror = (event) => {
	console.log(
		"error",
		event.constructor.name,
		JSON.stringify(event.message),
		event.error?.name,
	);
};
ws.onclose = (event) => {
	const elapsed = performance.now() - started;
	console.log("close", event.code, event.wasClean, ws.readyState);
	console.log("within undici's connect timeout", elapsed > 9_000 && elapsed < 20_000);
	for (const socket of sockets) socket.destroy();
	server.close();
};
