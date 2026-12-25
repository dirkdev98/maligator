import { once } from "node:events";
import { createServer, get, IncomingMessage } from "node:http";
import * as net from "node:net";

const constructed = new IncomingMessage(null);
constructed.headers.own = "1";
constructed.trailers.own = "2";
console.log(constructed.headers, constructed.trailers, constructed.rawHeaders);
console.log(constructed.headersDistinct, constructed.trailersDistinct);
console.log(constructed.rawTrailers, constructed.method, constructed.url);
constructed.headers = { replaced: "1" };
console.log(constructed.headers, new IncomingMessage(null).headers);

function describeDistinct(label, message) {
	const { headersDistinct, trailersDistinct } = message;
	console.log(label, headersDistinct === message.headersDistinct);
	console.log(
		headersDistinct["x-field"],
		headersDistinct["set-cookie"],
		trailersDistinct,
	);
	console.log(Object.getPrototypeOf(headersDistinct));
}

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
	"x-field: 2",
	"Set-Cookie: a=1",
	"Set-Cookie: b=2",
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
			describeDistinct("response", response);
			resolve();
		});
	}),
);
upstream.close();

const server = createServer((request, response) => {
	describe("request headers", request.headers);
	describeDistinct("request", request);
	response.setHeader("x-field", "1");
	console.log("getHeaders", Object.getPrototypeOf(response.getHeaders()));
	response.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const socket = net.connect(server.address().port, "127.0.0.1");
socket.write(
	"GET / HTTP/1.1\r\nHost: a\r\nX-Field: 1\r\nx-field: 2\r\n__proto__: x\r\nConstructor: own\r\nConnection: close\r\n\r\n",
);
socket.resume();
await once(socket, "close");
server.close();
