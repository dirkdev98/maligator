const assert = require("node:assert/strict");
const api = process.env.RAW_TLS === "1" ? require("node:https") : require("node:http");

const agent = new api.Agent({ keepAlive: true, maxSockets: 1 });
const options = {
	host: "127.0.0.1",
	port: Number(process.env.RAW_PORT),
	servername: "localhost",
	agent,
};
const callbacks = [];

function write(target, bytes, label) {
	return target.write(bytes, (error) => {
		assert.ifError(error);
		callbacks.push(label);
	});
}

const mode = process.env.RAW_MODE;
const headers = mode === "fixed" ? { "Content-Length": 2 } : {};
const pooled = mode === "release" || mode === "idle";
if (pooled)
	agent.once("free", () => {
		assert.equal(callbacks.includes("large"), false);
		console.log("free");
	});
const req = api.request({ ...options, headers, method: "POST" });
req.on("socket", (socket) => {
	if (!pooled) {
		write(socket, "PRE\n", "pre");
		write(req, "A", "A");
		write(socket, "MID\n", "mid");
		req.end("B", () => callbacks.push("end"));
		write(socket, "POST\n", "post");
	} else {
		req.end();
	}
});
req.on("response", (response) => {
	response.resume();
	response.on("end", () => {
		if (!pooled) return;
		if (mode === "idle") agent.once("free", follow);
		else follow(req.socket);
	});
});

function follow(socket) {
	const payload = Buffer.alloc(8 * 1024 * 1024, 97);
	assert.equal(write(socket, payload, "large"), false);
	socket.once("drain", () => callbacks.push("drain"));
	api.get(options, (next) => {
		assert.equal(next.socket, socket);
		next.resume();
		next.on("end", () => agent.destroy());
	});
}
process.on("exit", () => {
	console.log(callbacks.join(" "));
});
