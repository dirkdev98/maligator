import { createServer } from "node:http";
import { connect } from "node:net";

const large = "a".repeat(300 * 1024);
const handlers = {
	"/one-tick": (response) => {
		response.write("a");
		response.write("b");
		response.end();
	},
	"/with-end-data": (response) => {
		response.write("a");
		response.write("bc");
		response.end("d");
	},
	"/two-ticks": (response) => {
		response.write("a");
		response.write("b");
		setTimeout(() => {
			response.write("c");
			response.write("d");
			response.end();
		}, 10);
	},
	"/after-flushed-head": (response) => {
		response.flushHeaders();
		setTimeout(() => {
			response.write("a");
			response.write("b");
			response.end();
		}, 10);
	},
	"/after-write-head": (response) => {
		response.writeHead(200);
		response.write("a");
		response.write("b");
		response.end("c");
	},
	"/empty-writes": (response) => {
		response.write("");
		response.write("a");
		response.write("");
		response.end();
	},
	"/microtask": (response) => {
		response.write("a");
		queueMicrotask(() => {
			response.write("b");
			response.end();
		});
	},
	"/callbacks": (response) => {
		response.write("a", () => console.log("callback a"));
		response.write("b", () => console.log("callback b"));
		response.end(() => console.log("end callback"));
	},
	"/length": (response) => {
		response.setHeader("Content-Length", "3");
		response.write("a");
		response.write("bc");
		response.end();
	},
	"/large": (response) => {
		response.write("b");
		response.write(large);
		response.write("c");
		response.end();
	},
};
const server = createServer((request, response) => handlers[request.url](response));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

// Chunk sizes and payloads stay readable for a body larger than a socket read.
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
	return `chunks ${JSON.stringify(sizes)} payload ${payload === `b${large}c`}`;
};
const exchange = (method, path) =>
	new Promise((resolve) => {
		const socket = connect(server.address().port, "127.0.0.1", () => {
			socket.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
		});
		let received = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk) => {
			received += chunk;
		});
		socket.on("end", () => {
			console.log(
				method,
				path,
				describe(received.slice(received.indexOf("\r\n\r\n") + 4)),
			);
			resolve();
		});
	});
for (const path of Object.keys(handlers)) await exchange("GET", path);
await exchange("HEAD", "/one-tick");
server.close();
