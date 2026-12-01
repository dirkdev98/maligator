import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const mode = process.env.MAL_WILDCARD_CASE;
const port = Number(process.env.MAL_WILDCARD_PORT || 0);
const respond = (_request, response) => response.end("served");

function exchange(api, host, port) {
	return new Promise((resolve) => {
		const options = { host, port, rejectUnauthorized: false };
		const socket = api === "https" ? tls.connect(options) : net.connect(options);
		if (api !== "net") {
			socket.once(api === "https" ? "secureConnect" : "connect", () => {
				socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
			});
		}
		let data = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			data += chunk;
		});
		socket.once("error", (error) => resolve(error.code));
		socket.once("end", () => resolve(api === "net" ? data : data.split("\r\n\r\n")[1]));
	});
}

for (const api of ["net", "http", "https"]) {
	const server =
		api === "net"
			? net.createServer((socket) => socket.end("served"))
			: api === "http"
				? http.createServer(respond)
				: https.createServer(
						{
							cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
							key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
						},
						respond,
					);
	const ready = once(server, "listening");
	if (mode === "only") server.listen({ port, ipv6Only: true });
	else if (mode === "truthy") server.listen({ port, ipv6Only: 1 });
	else server.listen(port);
	try {
		await ready;
	} catch (error) {
		if (!port) throw error;
		console.log(api, error.code, error.syscall, error.address, error.port === port);
		continue;
	}
	try {
		const bound = server.address();
		console.log(
			api,
			bound.address,
			bound.family,
			port ? bound.port === port : bound.port > 0,
		);
		if (!port) {
			if (bound.family === "IPv6")
				console.log("::1", await exchange(api, "::1", bound.port));
			console.log("127.0.0.1", await exchange(api, "127.0.0.1", bound.port));
		}
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}
