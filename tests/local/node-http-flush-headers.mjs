import { createServer, request } from "node:http";
import { connect } from "node:net";

// Each peer acts only once the other side saw the flushed head, and gives up after a
// while, so a head held back until the first body write shows up in the output.
const signal = () => {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
};
const seen = (label, { promise, resolve }) => {
	const timer = setTimeout(() => {
		console.log(label, "held back");
		resolve();
	}, 2000);
	return promise.finally(() => clearTimeout(timer));
};

const responseHead = signal();
const requestHead = signal();
const server = createServer((incoming, response) => {
	if (incoming.url === "/events") {
		response.setHeader("content-type", "text/event-stream");
		response.flushHeaders();
		console.log("headersSent after flushHeaders", response.headersSent);
		response.flushHeaders();
		void seen("response head", responseHead).then(() => {
			response.write("data: 1\n\n");
			response.end();
		});
		return;
	}
	requestHead.resolve();
	console.log("upload framing", incoming.headers["transfer-encoding"]);
	let body = "";
	incoming.setEncoding("utf8");
	incoming.on("data", (chunk) => {
		body += chunk;
	});
	incoming.on("end", () => response.end(body));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

await new Promise((resolve) => {
	const socket = connect(port, "127.0.0.1", () => {
		socket.write("GET /events HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
	});
	let received = "";
	let headEnd = -1;
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => {
		received += chunk;
		if (headEnd >= 0 || (headEnd = received.indexOf("\r\n\r\n")) < 0) return;
		const [status, ...fields] = received.slice(0, headEnd).split("\r\n");
		// Date and Keep-Alive vary by clock and are covered with the response framing.
		const stable = fields.filter((field) => !/^(date|keep-alive):/i.test(field));
		console.log("head before body", JSON.stringify([status, ...stable.sort()]));
		console.log("body bytes with the head", received.length - headEnd - 4);
		responseHead.resolve();
	});
	socket.on("end", () => {
		console.log("chunked body", JSON.stringify(received.slice(headEnd + 4)));
		resolve();
	});
});

const upload = request({ port, host: "127.0.0.1", method: "POST", path: "/upload" });
upload.flushHeaders();
console.log("request headersSent after flushHeaders", upload.headersSent);
await seen("request head", requestHead);
const reply = await new Promise((resolve) => {
	upload.on("response", (response) => {
		let body = "";
		response.setEncoding("utf8");
		response.on("data", (chunk) => {
			body += chunk;
		});
		response.on("end", () => resolve(body));
	});
	upload.end("payload");
});
console.log("upload echoed", reply);
server.close();
