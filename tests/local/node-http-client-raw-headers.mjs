import { request } from "node:http";
import { createServer } from "node:net";

// A raw server reports every byte a request carried, so the rendered head and the
// body framing chosen in the constructor stay observable.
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
	socket.on("close", () => report(received));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

const scrub = (text) => text.replaceAll(`:${port}`, ":PORT");

function attempt(label, action, message = true) {
	try {
		action();
		console.log(label, "ok");
	} catch (error) {
		console.log(label, error.code, message ? error.message : "");
	}
}

const send = (label, options, body) =>
	new Promise((resolve) => {
		report = (wire) => {
			console.log(label, "wire", scrub(JSON.stringify(wire)));
			resolve();
		};
		const outgoing = request({ port, host: "127.0.0.1", agent: false, ...options });
		outgoing.on("response", (response) => response.resume());
		console.log(
			label,
			"headersSent",
			outgoing.headersSent,
			scrub(JSON.stringify(outgoing._header)),
		);
		console.log(label, "stored", scrub(JSON.stringify(outgoing.getHeaders())));
		attempt(`${label} setHeader`, () => outgoing.setHeader("x-late", "1"));
		attempt(`${label} removeHeader`, () => outgoing.removeHeader("x-late"));
		outgoing.end(body);
	});

await send("flat", { headers: ["X-A", "1", "x-b", ["2", "3"]] });
await send("nested", {
	headers: [
		["X-Nested", "v"],
		["Host", "example.test"],
	],
});
await send("empty", { headers: [] });
await send(
	"chunked",
	{ method: "POST", headers: ["Content-Type", "text/plain"] },
	"hello",
);
await send("own length", { method: "POST", headers: ["Content-Length", "5"] }, "hello");
await send(
	"expect object",
	{ method: "PUT", headers: { expect: "100-continue", "content-length": "2" } },
	"ok",
);
attempt("odd list", () => request({ port, host: "127.0.0.1", headers: ["x-odd"] }));
attempt(
	"bad name",
	() => request({ port, host: "127.0.0.1", headers: ["bad name", "1"] }),
	false,
);
attempt(
	"bad value",
	() => request({ port, host: "127.0.0.1", headers: [["x-bad", "a\nb"]] }),
	false,
);
server.close();
