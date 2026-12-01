const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");

const mode = process.env.SOCKET_MODE;
const secure = process.env.SOCKET_TLS === "1";
const transport = secure ? https : http;
const endpoint = {
	host: secure ? "localhost" : "127.0.0.1",
	port: Number(process.env.SOCKET_PORT),
};

function observeExit(socket, cleanup) {
	assert.equal(socket.unref().unref(), socket);
	if (mode.endsWith("Ref")) assert.equal(socket.ref().ref(), socket);
	console.log("idle");
	setTimeout(() => {
		console.log("referenced");
		cleanup();
	}, 80).unref();
}

function clientLifetime() {
	const connected = (socket) => observeExit(socket, () => socket.destroy());
	if (secure) {
		const socket = tls.connect({ ...endpoint, servername: "localhost" }, () =>
			connected(socket),
		);
	} else {
		const socket = net.createConnection(endpoint, () => connected(socket));
	}
}

function peerLifetime() {
	const ready = (peer) => {
		peer.on("data", () => {
			server.unref();
			observeExit(peer, () => peer.destroy());
		});
	};
	const server = secure
		? tls.createServer(
				{
					key: fs.readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
					cert: fs.readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
				},
				ready,
			)
		: net.createServer(ready);
	server.listen(0, "127.0.0.1", () => {
		const options = { ...endpoint, port: server.address().port };
		const send = () => {
			client.unref();
			client.write("ready");
		};
		const client = secure
			? tls.connect(options, send)
			: net.createConnection(options, send);
	});
}

function poolLifetime() {
	const agent = new transport.Agent({ keepAlive: true });
	if (mode === "suppliedPool")
		agent.createConnection = (options) =>
			secure
				? tls.connect({ ...options, servername: "localhost" })
				: net.connect(options);
	agent.on("free", (socket) => {
		if (mode.endsWith("Ref")) socket.ref();
		console.log("idle");
		setTimeout(() => {
			console.log("referenced");
			agent.destroy();
		}, 80).unref();
	});
	transport.get({ ...endpoint, agent }, (res) => res.resume());
}

async function observeTransport() {
	const agent = new transport.Agent({ keepAlive: true });
	let socket;
	let written = 0;
	const raw = [];
	for (let i = 0; i < 2; i++) {
		await new Promise((resolve, reject) => {
			const req = transport.request({ ...endpoint, agent, method: "POST" }, (res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => {
					assert.equal(body, "payload");
					written = Number(res.headers["x-received"]);
					assert.equal(socket.bytesWritten, written);
					resolve();
				});
			});
			req.on("error", reject);
			req.on("socket", (current) => {
				assert.equal(current.bytesWritten, written);
				if (i === 0) {
					socket = current;
					assert.equal(socket.setNoDelay(false), socket);
					assert.equal(socket.setKeepAlive({ enable: true, initialDelay: 2100 }), socket);
					socket.on("data", (chunk) => raw.push(chunk));
				} else {
					assert.equal(socket, current);
					assert.equal(socket.remotePort, endpoint.port);
					assert.equal(socket.remoteAddress, "127.0.0.1");
				}
			});
			req.end("payload");
		});
	}
	const wire = Buffer.concat(raw);
	assert.equal(socket.bytesRead, wire.length);
	assert.equal(wire.toString().split("HTTP/1.1 200").length, 3);
	assert.ok(wire.toString().includes("payload"));
	const read = socket.bytesRead;
	const closed = new Promise((resolve) => socket.once("close", resolve));
	agent.destroy();
	await closed;
	assert.equal(socket.bytesRead, read);
	assert.equal(socket.bytesWritten, written);
	console.log("pass");
}

async function observeOnceOnReuse() {
	const agent = new transport.Agent({ keepAlive: true, maxSockets: 1 });
	let raw = 0;
	let socket;
	const removed = () => assert.fail("removed data listener ran");
	for (let i = 0; i < 3; i++) {
		await new Promise((resolve, reject) => {
			const req = transport.get(
				{ ...endpoint, path: "/proxy", headers: { "x-origin": "body" }, agent },
				(res) => {
					if (i === 1) assert.equal(raw, 1);
					res.on("end", resolve);
					res.resume();
				},
			);
			req.on("error", reject);
			req.on("socket", (current) => {
				if (socket) assert.equal(current, socket);
				socket = current;
				if (i === 1) {
					socket.on("data", removed);
					socket.off("data", removed);
					socket.prependOnceListener("data", () => raw++);
				}
			});
		});
	}
	assert.equal(raw, 1);
	agent.destroy();
	console.log("pass");
}

async function proxyHooks() {
	class ProxyAgent extends http.Agent {
		addRequest(req, options) {
			req.setHeader("x-origin", options.host);
			super.addRequest(req, { ...options, port: endpoint.port });
		}
		createSocket(req, options, done) {
			assert.equal(req.socket, null);
			setImmediate(() => {
				super.createSocket(req, { ...options, host: endpoint.host }, (error, socket) => {
					assert.equal(error, null);
					done(error, socket);
				});
			});
		}
	}
	const agent = new ProxyAgent();
	await new Promise((resolve, reject) => {
		http
			.get({ host: "origin.example", path: "/proxy", agent }, (res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => {
					assert.equal(body, "origin.example");
					resolve();
				});
			})
			.on("error", reject);
	});
	console.log("pass");
}

if (mode.startsWith("client")) clientLifetime();
else if (mode.startsWith("peer")) peerLifetime();
else if (mode.startsWith("pool") || mode === "suppliedPool") poolLifetime();
else if (mode === "transport") observeTransport();
else if (mode === "proxy") proxyHooks();
else if (mode === "onceOnReuse") observeOnceOnReuse();
else if (mode === "active" || mode === "activeRef") {
	const request = transport.request(endpoint);
	request.on("error", () => {});
	request.on("socket", (socket) => {
		socket.on("connect", () => {
			socket.setTimeout(3000);
			observeExit(socket, () => socket.destroy());
		});
	});
} else if (mode === "destroy") {
	const error = new Error("cancel socket");
	const request = transport.request(endpoint);
	request.on("socket", (socket) => socket.destroy(error));
	request.on("error", (received) => {
		assert.equal(received, error);
		console.log("error");
	});
	request.on("close", () => console.log("close"));
}
