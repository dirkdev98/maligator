import { request } from "node:http";
import { createServer } from "node:net";

// The raw server answers once the request body ends and reports the body bytes the
// connection carried, so the client's chunk framing shows up as sent.
let report;
const server = createServer((socket) => {
	let received = "";
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => {
		received += chunk;
		const head = received.indexOf("\r\n\r\n");
		if (head < 0) return;
		const length = /content-length: (\d+)/i.exec(received.slice(0, head));
		const body = received.slice(head + 4);
		if (length ? body.length < Number(length[1]) : !body.endsWith("0\r\n\r\n")) return;
		socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
	});
	socket.on("close", () => report(received.slice(received.indexOf("\r\n\r\n") + 4)));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

const large = "a".repeat(300 * 1024);
// Chunk sizes stay readable for a body larger than a socket read.
const describe = (body) => {
	if (body.length < 1024) return JSON.stringify(body);
	const sizes = [];
	let payload = "";
	for (let at = 0; ;) {
		const line = body.indexOf("\r\n", at);
		const size = parseInt(body.slice(at, line), 16);
		sizes.push(size);
		if (size === 0) break;
		payload += body.slice(line + 2, line + 2 + size);
		at = line + 2 + size + 2;
	}
	return `chunks ${JSON.stringify(sizes)} payload ${payload.length}`;
};

const send = (label, act, headers = {}) =>
	new Promise((resolve) => {
		const events = [];
		const log = (event) => events.push(event);
		report = (body) => {
			console.log(label, describe(body), events.join(", "));
			resolve();
		};
		const outgoing = request({
			port,
			host: "127.0.0.1",
			method: "POST",
			path: "/",
			headers,
			agent: false,
		});
		outgoing.on("response", (response) => response.resume());
		outgoing.on("drain", () => log("drain"));
		// Writes made once the socket is connected go out through a published socket.
		outgoing.on("socket", (socket) => socket.once("connect", () => act(outgoing, log)));
	});

await send("one tick", (outgoing) => {
	outgoing.write("a");
	outgoing.write("b");
	outgoing.end();
});
await send("end data", (outgoing) => {
	outgoing.write("a");
	outgoing.write("bc");
	outgoing.end("d");
});
await send("two ticks", (outgoing) => {
	outgoing.write("a");
	outgoing.write("b");
	setTimeout(() => {
		outgoing.write("c");
		outgoing.end("d");
	}, 10);
});
await send("callbacks", (outgoing, log) => {
	log(`write ${outgoing.write("a", () => log("callback a"))}`);
	log(`write ${outgoing.write("b", () => log("callback b"))}`);
	outgoing.end(() => log("end callback"));
});
await send("callbacks across ticks", (outgoing, log) => {
	outgoing.write("a", () => log("callback a"));
	setTimeout(() => {
		outgoing.write("b", () => log("callback b"));
		outgoing.end("c", () => log("end callback"));
	}, 10);
});
await send("large", (outgoing, log) => {
	outgoing.write("b", () => log("callback b"));
	log(`write ${outgoing.write(large, () => log("callback large"))}`);
	outgoing.write("c", () => log("callback c"));
	outgoing.end(() => log("end callback"));
});
await send("drain then write", (outgoing, log) => {
	log(`write ${outgoing.write(large, () => log("callback large"))}`);
	outgoing.once("drain", () => {
		outgoing.write("c", () => log("callback c"));
		outgoing.end(() => log("end callback"));
	});
});
await send(
	"length",
	(outgoing, log) => {
		outgoing.write("a", () => log("callback a"));
		outgoing.write("bc", () => log("callback bc"));
		outgoing.end(() => log("end callback"));
	},
	{ "content-length": "3" },
);
server.close();
