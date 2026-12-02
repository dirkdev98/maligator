const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");
const { Duplex } = require("node:stream");

const port = Number(process.env.ORIGIN_PORT);
const options = { host: "origin.example", path: "/echo", method: "POST" };

function exchange(api, extra, socket) {
	return new Promise((resolve, reject) => {
		const req = api.request({ ...options, ...extra }, (res) => {
			assert.equal(res.socket, socket());
			let body = "";
			res.on("data", (chunk) => {
				body += chunk.toString();
			});
			res.on("end", () => resolve({ req, body }));
			res.on("error", reject);
		});
		req.on("error", reject);
		assert.equal(req.socket, null);
		req.on("socket", (assigned) => {
			assert.equal(req.socket, assigned);
			assert.equal(assigned, socket());
		});
		req.write("one");
		req.end("two");
	});
}

async function pooled(api) {
	let stream;
	let writes = 0;
	const agent = new (class extends api.Agent {
		createConnection(opts) {
			assert.equal(opts.host, "origin.example");
			assert.equal(opts.servername, api === https ? "localhost" : "origin.example");
			stream = super.createConnection({
				host: api === https ? "localhost" : "127.0.0.1",
				port,
			});
			const write = stream.write;
			stream.write = function (...args) {
				writes++;
				return write.apply(this, args);
			};
			return stream;
		}
	})({ keepAlive: true, ...(api === https ? { servername: "localhost" } : {}) });
	try {
		const a = await exchange(api, { agent }, () => stream);
		assert.equal(a.body, "origin.example /echo onetwo");
		await new Promise((done) => setImmediate(done));
		const first = stream;
		const b = await exchange(api, { agent }, () => stream);
		assert.equal(b.body, a.body);
		assert.equal(b.req.reusedSocket, true);
		assert.equal(b.req.socket, first);
		assert.ok(writes > 0);
	} finally {
		agent.destroy();
	}
}

async function secure() {
	let stream;
	const createConnection = function (opts, callback) {
		assert.equal(this, opts);
		assert.equal(opts.path, undefined);
		stream = tls.connect({ host: "localhost", port });
		stream.once("secureConnect", () => callback(null, stream));
	};
	const result = await exchange(https, { createConnection }, () => stream);
	assert.equal(result.req.agent, undefined);
	assert.equal(result.body, "origin.example:80 /echo onetwo");
}

async function forward() {
	let stream;
	const agent = new (class extends http.Agent {
		addRequest(req, opts) {
			req.path = "http://" + opts.host + req.path;
			req.setHeader("Proxy-Connection", "close");
			super.addRequest(req, opts);
		}
		createSocket(req, opts, callback) {
			setImmediate(() => {
				req._header = null;
				req._implicitHeader();
				assert.ok(req._header.startsWith("POST http://origin.example/echo HTTP/1.1\r\n"));
				super.createSocket(req, opts, callback);
			});
		}
		createConnection() {
			stream = net.connect(port, "127.0.0.1");
			return stream;
		}
	})();
	const result = await exchange(http, { agent }, () => stream);
	assert.equal(result.body, "origin.example http://origin.example/echo onetwo");
}

async function tunnel(secure, direct) {
	let stream;
	const api = secure ? https : http;
	function connectTunnel(opts, assign) {
		stream = net.connect(Number(process.env.PROXY_PORT), "127.0.0.1");
		stream.on("connect", () =>
			stream.write(
				"CONNECT " +
					opts.host +
					":" +
					(secure ? 443 : 80) +
					" HTTP/1.1\r\nHost: " +
					opts.host +
					"\r\n\r\n",
			),
		);
		let head = "";
		const handshake = (chunk) => {
			head += chunk.toString();
			if (!head.endsWith("\r\n\r\n")) return;
			assert.ok(head.startsWith("HTTP/1.1 200"));
			stream.removeListener("data", handshake);
			if (secure) {
				stream = tls.connect({ socket: stream, servername: "localhost" });
				stream.once("secureConnect", () => assign(stream));
			} else assign(stream);
		};
		stream.on("data", handshake);
	}
	const agent = new api.Agent();
	if (direct)
		agent.addRequest = (req, opts) =>
			connectTunnel(opts, (socket) => req.onSocket(socket));
	else
		agent.createConnection = (opts, done) =>
			connectTunnel(opts, (socket) => done(null, socket));
	assert.equal(
		(await exchange(api, { agent }, () => stream)).body,
		"origin.example /echo onetwo",
	);
}

async function duplex() {
	let wire = "";
	const socket = new Duplex({
		read() {},
		write(chunk, encoding, done) {
			wire += chunk.toString();
			if (wire.endsWith("0\r\n\r\n")) {
				this.push(
					Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r"),
				);
				this.push(Buffer.from("\n2\r\nde\r\n0\r\n\r\n"));
			}
			done();
		},
	});
	const result = await exchange(http, { createConnection: () => socket }, () => socket);
	assert.equal(result.body, "abcde");
	assert.ok(wire.startsWith("POST /echo HTTP/1.1\r\n"));
	assert.ok(wire.includes("3\r\none\r\n3\r\ntwo\r\n"));
}

async function factoryError() {
	for (const direct of [true, false]) {
		const sentinel = new Error("factory failed");
		const make = (_opts, callback) => {
			setImmediate(() => callback(sentinel));
		};
		const config = direct
			? { createConnection: make }
			: { agent: Object.assign(new http.Agent(), { createConnection: make }) };
		const events = [];
		await new Promise((resolve) => {
			const req = http.get(config);
			req.on("socket", () => events.push("socket"));
			req.on("error", (err) => {
				assert.equal(err, sentinel);
				events.push("error");
				setImmediate(resolve);
			});
			req.on("close", () => events.push("close"));
		});
		assert.deepEqual(events, direct ? ["error"] : ["error", "close"]);
	}
}

async function closed() {
	const events = [];
	await new Promise((resolve, reject) => {
		const request = http.get({
			...options,
			path: "/close",
			createConnection: () => net.connect(port, "127.0.0.1"),
		});
		request.on("response", () => reject(new Error("unexpected response")));
		request.on("socket", (socket) => {
			socket.on("end", () => events.push("socket end"));
			socket.on("close", () => {
				events.push("socket close");
				resolve();
			});
		});
		request.on("error", (err) => events.push(err.code));
		request.on("close", () => events.push("request close"));
	});
	assert.deepEqual(events, ["ECONNRESET", "socket end", "request close", "socket close"]);
}

async function headerLimit() {
	await new Promise((resolve, reject) => {
		const req = http.get({
			...options,
			path: "/large-header",
			maxHeaderSize: 64,
			createConnection: () => net.connect(port, "127.0.0.1"),
		});
		req.on("response", () => reject(new Error("accepted oversized headers")));
		req.on("error", (err) => {
			assert.equal(err.code, "HPE_HEADER_OVERFLOW");
			resolve();
		});
	});
}

async function early() {
	const req = http.request({
		...options,
		path: "/early",
		createConnection: () => net.connect(port, "127.0.0.1"),
	});
	await new Promise((resolve, reject) => {
		req.on("error", reject);
		req.on("response", (res) => {
			assert.equal(res.statusCode, 202);
			assert.equal(req.writableEnded, false);
			res.on("end", () => {
				req.end();
				resolve();
			});
			res.resume();
		});
		req.write("first");
	});
}

async function truncated() {
	const events = [];
	await new Promise((resolve, reject) => {
		const req = http.request({
			...options,
			path: "/truncate",
			createConnection: () => net.connect(port, "127.0.0.1"),
		});
		req.on("socket", (socket) => {
			socket.on("end", () => events.push("socket end"));
			socket.on("close", () => events.push("socket close"));
		});
		req.on("error", reject);
		req.on("close", () => events.push("request close"));
		req.on("response", (res) => {
			res.on("data", () => req.end());
			res.on("aborted", () => events.push("aborted"));
			res.on("error", (e) => events.push(e.code));
			res.on("close", resolve);
		});
		req.write("request");
	});
	assert.deepEqual(events, [
		"socket end",
		"aborted",
		"request close",
		"socket close",
		"ECONNRESET",
	]);
}

async function socketError() {
	const sentinel = new Error("stream failed");
	const events = [];
	await new Promise((resolve) => {
		const req = http.request({
			...options,
			createConnection: () => net.connect(port, "127.0.0.1"),
		});
		req.on("socket", (socket) => {
			socket.on("error", (err) => {
				assert.equal(err, sentinel);
				events.push("socket error");
			});
			req.destroy(sentinel);
		});
		req.on("error", (err) => {
			assert.equal(err, sentinel);
			events.push("request error");
		});
		req.on("close", () => {
			events.push("close");
			resolve();
		});
	});
	assert.deepEqual(events, ["request error", "socket error", "close"]);
}

const cases = {
	tcp: () => pooled(http),
	tlsPool: () => pooled(https),
	secure,
	tunnel: () => tunnel(false, false),
	forward,
	onSocket: () => tunnel(false, true),
	tlsTunnel: () => tunnel(true, true),
	duplex,
	factoryError,
	closed,
	headerLimit,
	early,
	socketError,
	truncated,
};
cases[process.env.SOCKET_CASE]()
	.then(() => console.log("PASS"))
	.catch((error) => {
		console.error(error.stack);
		process.exitCode = 1;
	});
