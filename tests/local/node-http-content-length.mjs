import { once } from "node:events";
import { Agent, createServer, request } from "node:http";
import * as net from "node:net";

const DECLARED_LENGTH = 3;
const endings = {
	exact: (message) => message.end("abc"),
	surplusEnd: (message) => message.end("5 €"),
	surplusWrites: (message) => {
		message.write("ab");
		message.write("cdef");
		message.end("g");
	},
	missing: (message) => message.end("a"),
	missingWrites: (message) => {
		message.write("a");
		message.end();
	},
};

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}

function finish(message, end) {
	message.setHeader("Content-Length", DECLARED_LENGTH);
	try {
		end(message);
	} catch (error) {
		console.log(error.name, error.code, error.message);
		message.destroy();
	}
}

/** What a keep-alive client reads for two requests, the second sent after the first answer. */
async function serverWire(end, strict) {
	const server = createServer((incoming, response) => {
		response.sendDate = false;
		response.strictContentLength = strict;
		response.on("finish", () => console.log("finish", incoming.url));
		finish(response, end);
	});
	const socket = net.connect(await listen(server), "127.0.0.1");
	let text = "";
	let closed = false;
	let progress = Promise.withResolvers();
	const proceed = () => {
		progress.resolve();
		progress = Promise.withResolvers();
	};
	socket.on("error", () => {});
	socket.on("data", (chunk) => {
		text += chunk.toString("latin1");
		proceed();
	});
	socket.on("close", () => {
		closed = true;
		proceed();
	});
	const bodies = () => text.split(/HTTP\/1.1 200 OK\r\n.*?\r\n\r\n/s).slice(1);
	for (const [index, path] of ["/1", "/2"].entries()) {
		if (closed) break;
		socket.write(`GET ${path} HTTP/1.1\r\nHost: a\r\n\r\n`);
		// The server closes the connection after a body shorter than the declared length.
		while (!closed && !(bodies()[index]?.length >= DECLARED_LENGTH))
			await progress.promise;
	}
	console.log("closed", closed);
	// The server closes its side once it has sent all it had, surplus included.
	socket.end();
	while (!closed) await progress.promise;
	server.close();
	return ["", ...bodies()].join("|");
}

/** The requests a server reads from two client requests over a keep-alive agent. */
async function clientWire(end, strict, bodyLength) {
	const connections = [];
	const server = net.createServer((socket) => {
		const index = connections.push("") - 1;
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			connections[index] += chunk.toString("latin1");
			const body = connections[index].split("\r\n\r\n").at(-1);
			if (body.length >= bodyLength)
				socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
		});
	});
	const port = await listen(server);
	const agent = new Agent({ keepAlive: true });
	for (const path of ["/1", "/2"]) {
		const outgoing = request({ host: "127.0.0.1", port, agent, method: "POST", path });
		outgoing.strictContentLength = strict;
		outgoing.on("response", (response) => response.resume());
		outgoing.on("error", (error) => console.log("error", error.code));
		const closed = new Promise((resolve) => outgoing.on("close", resolve));
		finish(outgoing, end);
		// The agent has its socket back, or has dropped it, right after this event.
		await closed;
	}
	agent.destroy();
	// The server has read everything once its last connection is closed.
	server.close();
	await once(server, "close");
	// A destroyed request may or may not have opened its connection first.
	return connections
		.filter(Boolean)
		.map((text) => text.replace(/POST .*?\r\n\r\n/gs, "|"))
		.join(" ");
}

const [side, ending, strict] = process.env.HTTP_LENGTH_CASE.split(" ");
const wire = side === "server" ? serverWire : clientWire;
const bodyLength = ending.startsWith("missing") ? 1 : DECLARED_LENGTH;
console.log(JSON.stringify(await wire(endings[ending], strict === "strict", bodyLength)));
