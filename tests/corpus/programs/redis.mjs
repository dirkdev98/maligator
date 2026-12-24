import { createClient } from "redis";
const c = createClient({
	socket: { port: 1, host: "127.0.0.1", reconnectStrategy: false },
});
c.on("error", () => {});
try {
	await c.connect();
} catch (e) {
	console.log(e.code ?? e.name);
}
