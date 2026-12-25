import { once } from "node:events";
import { Agent, createServer, request } from "node:http";
import * as net from "node:net";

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
	message.setHeader("Content-Length", 3);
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
	let answered = Promise.withResolvers();
	socket.on("error", () => {});
	socket.on("data", (chunk) => {
		text += chunk.toString("latin1");
		answered.resolve();
	});
	socket.on("close", () => answered.resolve());
	for (const path of ["/1", "/2"]) {
		if (socket.destroyed) break;
		socket.write(`GET ${path} HTTP/1.1\r\nHost: a\r\n\r\n`);
		await answered.promise;
		await new Promise((resolve) => setTimeout(resolve, 50));
		answered = Promise.withResolvers();
	}
	console.log("closed", socket.destroyed || socket.readableEnded);
	socket.destroy();
	server.closeAllConnections();
	server.close();
	return text.replace(/HTTP\/1.1 200 OK\r\n.*?\r\n\r\n/gs, "|");
}

/** The requests a server reads from two client requests over a keep-alive agent. */
async function clientWire(end, strict) {
	const connections = [];
	const server = net.createServer((socket) => {
		const index = connections.push("") - 1;
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			connections[index] += chunk.toString("latin1");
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
		await closed;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	agent.destroy();
	server.close();
	// A destroyed request may or may not have opened its connection first.
	return connections
		.filter(Boolean)
		.map((text) => text.replace(/POST .*?\r\n\r\n/gs, "|"))
		.join(" ");
}

const [side, ending, strict] = process.env.HTTP_LENGTH_CASE.split(" ");
const wire = side === "server" ? serverWire : clientWire;
console.log(JSON.stringify(await wire(endings[ending], strict === "strict")));
