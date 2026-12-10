import { createServer } from "node:http";
import { connect } from "node:net";

const handlers = {
	"/end": (response) => response.end("hello"),
	"/write": (response) => {
		response.write("hel");
		setTimeout(() => response.end("lo"), 10);
	},
	"/length": (response) => {
		response.setHeader("Content-Length", "5");
		response.end("hello");
	},
	"/empty": (response) => response.end(),
	"/no-content": (response) => {
		response.statusCode = 204;
		response.end();
	},
	"/keep-alive": (response) => {
		response.setHeader("Connection", "keep-alive");
		response.end("hello");
	},
};
const server = createServer((request, response) => handlers[request.url](response));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

// A plain HTTP/1.0 request follows a keep-alive probe on the same connection, so its
// answer shows that the server kept the connection open after the first response.
const exchange = (method, path, fields) =>
	new Promise((resolve) => {
		const head = [`${method} ${path} HTTP/1.0`, "Host: x", ...fields, "", ""].join(
			"\r\n",
		);
		const next = fields.includes("Connection: keep-alive")
			? "GET /end HTTP/1.0\r\nHost: x\r\n\r\n"
			: "";
		const socket = connect(port, "127.0.0.1", () => socket.write(head + next));
		let received = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk) => {
			received += chunk;
		});
		socket.on("end", () => {
			const wire = received.replace(/Date: [^\r]*\r\n/g, "");
			console.log(method, path, JSON.stringify(fields), JSON.stringify(wire));
			resolve();
		});
	});

for (const path of Object.keys(handlers)) {
	await exchange("GET", path, []);
	await exchange("GET", path, ["Connection: keep-alive"]);
}
await exchange("GET", "/end", ["Connection: keep-alive", "TE: chunked"]);
await exchange("GET", "/write", ["Connection: keep-alive", "TE: trailers, chunked"]);
await exchange("HEAD", "/end", ["Connection: keep-alive"]);
server.close();
