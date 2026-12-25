// The Node side of node-http-upgrade.cjs: a raw client that asks a server for another
// protocol, or a server that grants it. Prints one JSON line of what it saw.
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const net = require("node:net");
const tls = require("node:tls");

const [scenario, kind, secure, port] = process.argv.slice(2);
const fixtures = `${__dirname}/../fixtures/tls`;
const later = (ms) => new Promise((done) => setTimeout(done, ms));
const report = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

const requestHead = (kind, fields = "") =>
	kind === "connect"
		? `CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n${fields}\r\n`
		: `GET /chat HTTP/1.1\r\nHost: example.test\r\nConnection: Upgrade\r\nUpgrade: lines\r\n${fields}\r\n`;

const open = (options) =>
	new Promise((ready, reject) => {
		const socket =
			secure === "1"
				? tls.connect(
						{
							port,
							host: "127.0.0.1",
							servername: "localhost",
							ca: readFileSync(`${fixtures}/localhost-cert.pem`),
							...options,
						},
						() => ready(socket),
					)
				: net.connect({ port, host: "127.0.0.1", ...options }, () => ready(socket));
		socket.once("error", reject);
	});

/** Sends `parts` as packets of their own and resolves with all that comes back. */
async function exchange(parts, wait = 5000) {
	const socket = await open();
	socket.setNoDelay(true);
	let received = "";
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => {
		received += chunk;
	});
	const closed = new Promise((done) => {
		socket.on("error", () => {});
		socket.on("close", () => done("closed"));
	});
	for (const [index, part] of parts.entries()) {
		if (index > 0) await later(4);
		if (part.length > 0) socket.write(part, "latin1");
	}
	const outcome = await Promise.race([closed, later(wait).then(() => "open")]);
	socket.destroy();
	return { received: received.replace(/Date: [^\r]*/, "Date: X"), outcome };
}

/** Sends `total` patterned bytes and checks as many back, reading slowly at first. */
async function bulk(socket, total, prelude) {
	const block = Buffer.alloc(65536 + 7, "0123456789abcdef");
	let expected = 0;
	let wrong = 0;
	socket.on("data", (chunk) => {
		for (let i = 0; i < chunk.length; i += 997)
			if (chunk[i] !== block[(expected + i) % block.length]) wrong++;
		expected += chunk.length;
		if (expected % 5 === 0) {
			socket.pause();
			setTimeout(() => socket.resume(), 1);
		}
	});
	const ended = new Promise((done) => socket.once("end", done));
	if (prelude) socket.write(prelude);
	for (let sent = 0; sent < total; sent += block.length)
		if (!socket.write(block)) await new Promise((go) => socket.once("drain", go));
	socket.end();
	await ended;
	return { received: expected, wrong };
}

const clients = {
	async split() {
		const head = requestHead(kind);
		const wire = `${head}EARLY`;
		const seen = new Set();
		for (let at = head.length - 5; at <= wire.length; at++)
			seen.add(JSON.stringify(await exchange([wire.slice(0, at), wire.slice(at)])));
		report([...seen].map((line) => JSON.parse(line)));
	},
	async body() {
		const head = requestHead(kind, "Content-Length: 6\r\n");
		const wire = `${head}bodiedEARLY`;
		const seen = new Set();
		for (const at of [0, 1, 5, 6, 7])
			seen.add(
				JSON.stringify(
					await exchange([wire.slice(0, head.length + at), wire.slice(head.length + at)]),
				),
			);
		report([...seen].map((line) => JSON.parse(line)));
	},
	async chunkedBody() {
		const head = requestHead(kind, "Transfer-Encoding: chunked\r\n");
		report(await exchange([head, "3\r\nbod\r\n", "3\r\nied\r\n0\r\n\r\nEARLY"]));
	},
	async cutOff() {
		const socket = await open();
		socket.on("error", () => {});
		socket.write(`${requestHead(kind, "Content-Length: 6\r\n")}bod`);
		await later(20);
		socket.end();
		await new Promise((done) => socket.on("close", done));
		report("gone");
	},
	async ignored() {
		report(await exchange([requestHead(kind)], 300));
	},
	async held() {
		const socket = await open();
		socket.setEncoding("latin1");
		let received = "";
		socket.on("data", (chunk) => {
			received += chunk;
		});
		socket.on("error", () => {});
		const closed = new Promise((done) => socket.on("close", done));
		socket.write(requestHead(kind));
		await closed;
		report({ received });
	},
	async halfClose() {
		const socket = await open({ allowHalfOpen: true });
		socket.setEncoding("latin1");
		let received = "";
		socket.on("data", (chunk) => {
			received += chunk;
		});
		const ended = new Promise((done) => socket.on("end", done));
		socket.write(requestHead(kind));
		await ended;
		socket.end("after your end");
		await new Promise((done) => socket.on("close", done));
		report({ received });
	},
	async bulk() {
		const socket = await open();
		report(await bulk(socket, 6_000_000, requestHead(kind)));
	},
	async many() {
		const count = 2000;
		let ok = 0;
		let started = 0;
		const worker = async () => {
			while (started < count) {
				started++;
				const { received } = await exchange([`${requestHead(kind)}ping`]);
				if (received.endsWith("ping")) ok++;
			}
		};
		await Promise.all(Array.from({ length: 8 }, worker));
		report({ ok });
	},
};

/** What a server answers, by the path or CONNECT target the client names. */
async function serve() {
	const grant =
		"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lines\r\n\r\n";
	const accept = "HTTP/1.1 200 Connection established\r\n\r\n";
	const reply = kind === "connect" ? accept : grant;
	const connections = new Set();
	const reports = [];
	const listener = (socket) => {
		connections.add(socket);
		socket.on("close", () => connections.delete(socket));
		socket.on("error", () => {});
		socket.once("data", async function first(data) {
			const target = /^[A-Z]+ \/?([a-z0-9]+)/i.exec(data.toString("latin1"))?.[1] ?? "";
			if (target.startsWith("split")) {
				const wire = `${reply}EARLY`;
				const at = reply.length - 5 + Number(target.slice(5));
				socket.on("data", (chunk) => socket.write(`echo ${chunk}`));
				socket.write(wire.slice(0, at));
				await later(4);
				socket.write(wire.slice(at));
			} else if (target === "bulk") {
				socket.write(reply);
				const echoed = bulk(socket, 6_000_000).then(report);
				reports.push(echoed);
			} else if (target === "halfclose") {
				socket.write(`${reply}bye`);
				socket.end();
				let rest = "";
				socket.on("data", (chunk) => {
					rest += chunk;
				});
				reports.push(once(socket, "end").then(() => report({ rest })));
			} else if (target === "refused") {
				socket.write("HTTP/1.1 407 Auth\r\nContent-Length: 4\r\n\r\nbody");
			} else if (target === "ordinary") {
				socket.write("HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nordinary");
				socket.once("data", first);
			} else {
				socket.write(reply);
				socket.on("data", (chunk) => socket.write(`echo ${chunk}`));
			}
		});
	};
	const server =
		secure === "1"
			? tls.createServer(
					{
						allowHalfOpen: true,
						cert: readFileSync(`${fixtures}/localhost-server-cert.pem`),
						key: readFileSync(`${fixtures}/localhost-server-key.pem`),
					},
					listener,
				)
			: net.createServer({ allowHalfOpen: true }, listener);
	server.listen(0, "127.0.0.1", () => report({ port: server.address().port }));
	process.stdin.on("end", async () => {
		await Promise.all(reports);
		for (const socket of connections) socket.destroy();
		server.close();
	});
	process.stdin.resume();
}

if (scenario === "serve") serve();
else clients[scenario]();
