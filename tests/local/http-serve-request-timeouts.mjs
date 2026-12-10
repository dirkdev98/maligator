// maligator:http serve runs on the node:http transport, so a request still arriving when
// its deadline expires gets the same 408 (tests/native/http-request-timeouts.test.ts).

import net from "node:net";
import { serve } from "maligator:http";

const server = serve({
	hostname: "127.0.0.1",
	port: 0,
	headersTimeout: 300,
	requestTimeout: 600,
	fetch: async (request) => new Response(await request.text()),
});

function exchange(steps) {
	return new Promise((resolve) => {
		const socket = net.connect(server.port, "127.0.0.1");
		let received = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk) => {
			received += chunk;
		});
		socket.on("error", () => {});
		socket.on("close", () => resolve(received));
		socket.on("connect", () => {
			for (const step of steps) socket.write(step);
		});
	});
}

const show = (label, value) => console.log(label, JSON.stringify(value));

show("idle connection", await exchange([]));
show(
	"body stalled",
	await exchange(["POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nab"]),
);
await server.close();
