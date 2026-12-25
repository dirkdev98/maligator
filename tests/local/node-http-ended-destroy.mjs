import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect } from "node:net";
import { connect as connectSecure } from "node:tls";

const credentials = {
	key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
	cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
};
const requests = {
	GET: "GET / HTTP/1.1\r\nHost: example.test\r\n\r\n",
	POST: "POST / HTTP/1.1\r\nHost: example.test\r\nContent-Length: 4\r\n\r\nbody",
	"cut off POST":
		"POST / HTTP/1.1\r\nHost: example.test\r\nContent-Length: 9000\r\n\r\nbody",
};
const destroys = {
	response: (_, response) => response.destroy(),
	request: (request) => request.destroy(),
	socket: (request) => request.socket.destroy(),
	server: (request) => request.socket.server.closeAllConnections(),
};

/**
 * What the client receives and the events of the handler's two objects. Node orders those of
 * one against the other by how long its socket takes to close, so HTTP and HTTPS differ.
 */
async function exchange(secure, message, handler) {
	const events = { request: [], response: [] };
	const listener = (request, response) => {
		response.sendDate = false;
		for (const name of ["finish", "close", "error"])
			response.on(name, () => events.response.push(name));
		for (const name of ["aborted", "close", "error"])
			request.on(name, () => events.request.push(name));
		handler(request, response);
	};
	const server = secure
		? createSecureServer(credentials, listener)
		: createServer(listener);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const socket = secure
		? connectSecure({ port, host: "127.0.0.1", rejectUnauthorized: false })
		: connect(port, "127.0.0.1");
	let received = "";
	socket.setEncoding("latin1").on("data", (chunk) => (received += chunk));
	socket.on("error", () => {});
	socket.write(message);
	await new Promise((resolve) => socket.once("close", resolve));
	await new Promise((resolve) => server.close(resolve));
	await new Promise((resolve) => setImmediate(resolve));
	return [received.length, received.slice(0, 12), received.slice(-9), events];
}

for (const secure of [false, true]) {
	const scheme = secure ? "https" : "http";
	for (const [kind, message] of Object.entries(requests)) {
		for (const [target, destroy] of Object.entries(destroys)) {
			const small = await exchange(secure, message, (request, response) => {
				response.writeHead(413).end("too large");
				destroy(request, response);
			});
			console.log(scheme, kind, target, JSON.stringify(small));
		}
	}
	const large = await exchange(secure, requests.GET, (request, response) => {
		response.end("line\n".repeat(20_000) + "last line");
		request.destroy();
	});
	console.log(scheme, "large", JSON.stringify(large));
	const unfinished = await exchange(secure, requests.GET, (_, response) => {
		response.write("partial");
		setImmediate(() => response.destroy());
	});
	console.log(scheme, "unfinished", JSON.stringify(unfinished));
	const corked = await exchange(secure, requests.GET, (_, response) => {
		response.write("never sent");
		response.destroy();
	});
	console.log(scheme, "corked", JSON.stringify(corked));
}
