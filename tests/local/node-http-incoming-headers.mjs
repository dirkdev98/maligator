import { once } from "node:events";
import { createServer, get } from "node:http";
import * as net from "node:net";

function describe(label, fields) {
	console.log(
		label,
		Object.getPrototypeOf(fields) === Object.prototype,
		Object.getOwnPropertyNames(fields).filter((name) => name !== "host"),
		typeof fields.hasOwnProperty === "function" && fields.hasOwnProperty("x-field"),
		fields.constructor,
		{}.polluted,
	);
}

const answer = [
	"HTTP/1.1 200 OK",
	"X-Field: 1",
	"__proto__: polluted",
	"Constructor: own",
	"Transfer-Encoding: chunked",
	"",
	"0",
	"X-Field: trailer",
	"",
	"",
].join("\r\n");
const upstream = net.createServer((socket) =>
	socket.once("data", () => socket.end(answer)),
);
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
await new Promise((resolve) =>
	get({ host: "127.0.0.1", port: upstream.address().port, agent: false }, (response) => {
		describe("response headers", response.headers);
		console.log(response.rawHeaders.includes("__proto__"));
		response.resume().on("end", () => {
			describe("response trailers", response.trailers);
			resolve();
		});
	}),
);
upstream.close();

const server = createServer((request, response) => {
	describe("request headers", request.headers);
	response.setHeader("x-field", "1");
	console.log("getHeaders", Object.getPrototypeOf(response.getHeaders()));
	response.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const socket = net.connect(server.address().port, "127.0.0.1");
socket.write(
	"GET / HTTP/1.1\r\nHost: a\r\nX-Field: 1\r\n__proto__: x\r\nConstructor: own\r\nConnection: close\r\n\r\n",
);
socket.resume();
await once(socket, "close");
server.close();
