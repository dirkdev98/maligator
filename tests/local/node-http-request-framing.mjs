import { request } from "node:http";
import { createServer } from "node:net";

// The raw server answers once a request head arrives and reports every byte the
// connection carried when the client closes it, so a body that follows the head
// shows up however the client framed it.
let report;
const server = createServer((socket) => {
	let received = "";
	let answered = false;
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => {
		received += chunk;
		if (answered || !received.includes("\r\n\r\n")) return;
		answered = true;
		socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
	});
	socket.on("close", () => report(received.replace(/Host: [^\r]*\r\n/, "")));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

const send = (label, method, act, headers = {}) =>
	new Promise((resolve) => {
		report = (wire) => {
			console.log(label, method, JSON.stringify(wire));
			resolve();
		};
		const outgoing = request({
			port,
			host: "127.0.0.1",
			method,
			path: "/",
			headers,
			agent: false,
		});
		outgoing.on("response", (response) => response.resume());
		act(outgoing);
	});

for (const method of [
	"GET",
	"HEAD",
	"DELETE",
	"OPTIONS",
	"TRACE",
	"POST",
	"PUT",
	"get",
]) {
	await send("flushHeaders", method, (outgoing) => {
		outgoing.flushHeaders();
		outgoing.end();
	});
	await send("write", method, (outgoing) => {
		outgoing.write("ab");
		outgoing.end("c");
	});
	await send("end with data", method, (outgoing) => outgoing.end("abc"));
	await send("end", method, (outgoing) => outgoing.end());
}
await send("own length", "POST", (outgoing) => outgoing.end("abc"), {
	"content-length": "3",
	"x-after": "1",
});
server.close();
