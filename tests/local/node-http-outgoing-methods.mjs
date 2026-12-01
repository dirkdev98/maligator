import { createServer, OutgoingMessage, request } from "node:http";

function readBody(message, done) {
	let body = "";
	message.setEncoding("utf8");
	message.on("data", (chunk) => {
		body += chunk;
	});
	message.on("end", () => done(body));
}

const server = createServer((incoming, outgoing) => {
	readBody(incoming, (body) => {
		outgoing.setHeader("X-Trace", incoming.headers["x-trace"]);
		outgoing.write(body);
		outgoing.end("reply");
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
	const result = await new Promise((resolve, reject) => {
		const outgoing = request(
			{ host: "127.0.0.1", port: server.address().port, method: "POST", agent: false },
			(incoming) => {
				incoming.once("error", reject);
				readBody(incoming, (body) => resolve([incoming.headers["x-trace"], body]));
			},
		);
		outgoing.once("error", reject);
		const prototype = OutgoingMessage.prototype;
		for (const name of Object.keys(prototype)) {
			if (name === "setHeader") {
				const original = prototype[name];
				prototype[name] = function (key, value) {
					return original.call(this, key, key === "X-Trace" ? value + "!" : value);
				};
			} else if (name === "write" || name === "end") {
				const original = prototype[name];
				prototype[name] = function (chunk, ...args) {
					return original.call(this, name + "(" + chunk + ")", ...args);
				};
			}
		}
		outgoing.setHeader("X-Trace", "relay");
		outgoing.write("first");
		outgoing.end("last");
	});
	console.log(JSON.stringify(result));
} finally {
	await new Promise((resolve) => server.close(resolve));
}
