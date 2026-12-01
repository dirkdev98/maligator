const fs = require("node:fs");
const tls = require("node:tls");
const https = require("node:https");
const assert = require("node:assert/strict");

const payload = fs.readFileSync(process.env.TLS_PAYLOAD);
const http = process.env.TLS_PROTOCOL === "https";
if (process.env.TLS_PORT) {
	const options = {
		host: "localhost",
		port: Number(process.env.TLS_PORT),
		ca: fs.readFileSync("tests/fixtures/tls/localhost-cert.pem", "utf8"),
	};
	function receive(stream) {
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("end", () => {
			assert.ok(Buffer.concat(chunks).equals(payload), "echoed bytes differ");
			console.log("pass");
		});
	}
	if (http) {
		https
			.request({ ...options, method: "POST", agent: false }, (res) => {
				assert.equal(res.statusCode, 200);
				receive(res);
			})
			.end(payload);
	} else {
		const socket = tls.connect(options, () => socket.write(payload));
		receive(socket);
	}
} else {
	const options = {
		key: fs.readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
		cert: fs.readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
	};
	const server = http
		? https.createServer(options, (req, res) => {
				const chunks = [];
				req.on("data", (chunk) => chunks.push(chunk));
				req.on("end", () => res.end(Buffer.concat(chunks)));
			})
		: tls.createServer(options, (socket) => {
				const chunks = [];
				let received = 0;
				socket.on("data", (chunk) => {
					chunks.push(chunk);
					received += chunk.length;
					assert.ok(received <= payload.length);
					if (received === payload.length) socket.end(Buffer.concat(chunks));
				});
			});
	server.listen(0, "127.0.0.1", () => console.log("PORT " + server.address().port));
}
