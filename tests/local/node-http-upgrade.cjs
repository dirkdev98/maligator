// Upgrades and CONNECT on both sides of node:http, each against node-http-upgrade-peer.cjs in
// a Node process. Prints what the program sees; the peer's own report comes last.
const { spawn } = require("node:child_process");
const { readFileSync, readdirSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { Duplex } = require("node:stream");
const tls = require("node:tls");

const {
	HTTP_CASE: scenario,
	HTTP_KIND: kind,
	HTTP_TLS,
	HTTP_NODE,
	HTTP_PEER,
} = process.env;
const secure = HTTP_TLS === "1";
const fixtures = `${process.cwd()}/tests/fixtures/tls`;
const log = (...values) => console.log(...values);
const once = (emitter, event) =>
	new Promise((done) => emitter.once(event, (...values) => done(values)));
let garbage;
const later = (ms) => new Promise((done) => setTimeout(done, ms));

function peer(name, port) {
	const child = spawn(HTTP_NODE, [HTTP_PEER, name, kind, HTTP_TLS, String(port ?? "")], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	let output = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	const exited = once(child, "close").then(() => output.trim());
	return { child, exited };
}

const createServer = (options, listener) =>
	secure
		? https.createServer(
				{
					...options,
					cert: readFileSync(`${fixtures}/localhost-server-cert.pem`),
					key: readFileSync(`${fixtures}/localhost-server-key.pem`),
				},
				listener,
			)
		: http.createServer(options, listener);

async function listening(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}

const grant = () =>
	kind === "connect"
		? "HTTP/1.1 200 Connection established\r\n\r\n"
		: "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lines\r\n\r\n";

/** Runs one server against the peer and prints both sides. */
async function withServer(name, options, setup) {
	const server = createServer(options, (request, response) => {
		log("request", request.method, request.url, request.upgrade);
		response.end("ordinary");
	});
	setup(server);
	const port = await listening(server);
	log(await peer(name, port).exited);
	server.close();
	server.closeAllConnections();
}

const describe = (socket) =>
	[
		socket instanceof net.Socket,
		socket instanceof tls.TLSSocket,
		socket.encrypted,
		socket.readable,
		socket.writable,
		socket.destroyed,
		socket.readableFlowing,
		socket.connecting,
		socket.pending,
		socket.readyState,
		typeof socket.remotePort,
	].join(" ");

/** Collects what reaches the server's listener up to "EARLY", whatever the packets were. */
function gather(server, seen) {
	server.on(kind, (request, socket, head) => {
		socket.write(grant());
		let text = head.toString();
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		let waiting = 2;
		const done = () => {
			if (--waiting > 0) return;
			seen.add(`${request.url} body=${body} rest=${text}`);
			socket.end(`got ${text}`);
		};
		request.on("end", done);
		const check = () => text.endsWith("EARLY") && done();
		socket.on("data", (chunk) => {
			text += chunk;
			check();
		});
		check();
	});
}

const scenarios = {
	async serverSplit() {
		const seen = new Set();
		await withServer("split", {}, (server) => gather(server, seen));
		log([...seen].join("\n"));
	},
	async serverBody() {
		const seen = new Set();
		await withServer("body", {}, (server) => gather(server, seen));
		log([...seen].join("\n"));
	},
	async serverChunkedBody() {
		const seen = new Set();
		await withServer("chunkedBody", {}, (server) => gather(server, seen));
		log([...seen].join("\n"));
	},
	async serverCutOff() {
		await withServer("cutOff", {}, (server) => {
			server.on("clientError", (error, socket) => {
				log("client error", error.code);
				socket.destroy();
			});
			server.on(kind, (request, socket) => {
				request.resume();
				socket.resume();
				socket.on("error", () => {});
				socket.on("end", () => {
					log("socket end");
					socket.end();
				});
				socket.on("close", () => log("socket close"));
			});
		});
	},
	async serverUnheard() {
		await withServer("ignored", {}, () => {});
	},
	async serverDeclined() {
		const asked = [];
		await withServer(
			"ignored",
			{
				shouldUpgradeCallback(request) {
					asked.push(`${request.url} ${this instanceof (secure ? https : http).Server}`);
					return false;
				},
			},
			(server) => server.on(kind, (_, socket) => socket.end("heard")),
		);
		log("asked", asked.join());
		try {
			createServer({ shouldUpgradeCallback: 1 });
		} catch (error) {
			log(error.code, error.message);
		}
	},
	async serverThrows() {
		const uncaught = once(process, "uncaughtException");
		await withServer("held", {}, (server) => {
			server.on(kind, (_, socket) => {
				setTimeout(() => socket.end("still open"), 30);
				throw new Error("listener failed");
			});
		});
		log((await uncaught)[0].message);
	},
	async serverSocket() {
		await withServer("held", {}, (server) => {
			let first;
			let early = 0;
			server.on(secure ? "secureConnection" : "connection", (socket) => {
				first = socket;
				socket.marked = "mine";
				socket.on("close", () => early++);
			});
			server.on(kind, (request, socket, head) => {
				log(describe(socket), socket.server === server);
				log(socket === request.socket, socket === first, socket.marked, head.length);
				log(
					["data", "timeout", "drain"].map((event) => socket.listenerCount(event)).join(),
				);
				if (secure)
					log(socket.getProtocol(), socket.authorized, typeof socket.getCipher().name);
				socket.cork();
				socket.write("one ");
				socket.write("two ");
				log(socket.writableCorked);
				socket.uncork();
				socket.unshift("put back");
				log(String(socket.read()), socket.read());
				socket.setTimeout(20, () => {
					log("timeout", socket.timeout);
					socket.setTimeout(0);
					socket.destroy();
				});
				socket.on("close", (failed) => log("close", failed, early));
			});
		});
	},
	async serverClose() {
		await withServer("held", {}, (server) => {
			server.on(kind, (_, socket) => {
				server.close(() => log("server closed"));
				server.closeIdleConnections();
				server.closeAllConnections();
				setTimeout(() => {
					log("destroyed", socket.destroyed);
					socket.end("done");
				}, 30);
			});
		});
	},
	async serverHalfClose() {
		await withServer("halfClose", {}, (server) => {
			server.on(kind, async (_, socket) => {
				socket.end(`${grant()}first`);
				let text = "";
				for await (const chunk of socket) text += chunk;
				log("after end", text, socket.writableFinished);
			});
		});
	},
	async serverBulk() {
		await withServer("bulk", {}, (server) => {
			server.on(kind, (_, socket, head) => {
				socket.write(head);
				socket.pipe(socket);
			});
		});
	},
	async serverMany() {
		const alive = new Set();
		let upgrades = 0;
		let late = 0;
		/** What remains once collection had every chance to free it. */
		const measure = async () => {
			let sockets = Infinity;
			for (let round = 0; round < 200 && sockets > 20; round++) {
				for (let i = 0; i < 20; i++) garbage = new Array(50_000).fill(i);
				await later(1);
				sockets = [...alive].filter((socket) => socket.deref()).length;
			}
			return { sockets, descriptors: readdirSync("/dev/fd").length };
		};
		const server = createServer({});
		server.on(kind, (_, socket, head) => {
			upgrades++;
			alive.add(new WeakRef(socket));
			socket.setTimeout(300, () => {
				if (socket.destroyed) late++;
			});
			socket.end(head);
			socket.resume();
		});
		const port = await listening(server);
		const before = await measure();
		const report = await peer("many", port).exited;
		const after = await measure();
		log(report, upgrades);
		await later(400);
		log("kept", after.sockets > 20, after.descriptors > before.descriptors, late);
		server.close();
	},
	...Object.fromEntries(
		Object.entries({
			async clientSplit(port) {
				const seen = new Set();
				for (let at = 0; at <= 10; at++) {
					const [response, socket, head] = await granted(port, `split${at}`);
					let text = head.toString();
					const done = new Promise((settled) => {
						const check = () => text.includes("echo ask") && settled();
						socket.on("data", (chunk) => {
							text += chunk;
							check();
						});
					});
					while (text.length + (socket.readableLength ?? 0) < 5) await later(1);
					socket.write("ask");
					await done;
					seen.add(`${response.statusCode} ${response.upgrade} ${text}`);
					socket.destroy();
				}
				log([...seen].join("\n"));
			},
			async clientSocket(port) {
				const request = ask(port, "plain");
				const trace = [];
				for (const event of ["socket", "finish", "response", "close", "error", "abort"])
					request.on(event, () => trace.push(event));
				const [response, socket, head] = await new Promise((done) => {
					request.on(kind, (...values) => {
						trace.push(kind);
						done(values);
					});
					request.end();
				});
				log(trace.join(), request.destroyed);
				log(describe(socket), socket === request.socket, socket === response.socket);
				log(response.statusCode, response.complete, response.upgrade, head.length);
				log(
					["data", "timeout", "drain", "free"]
						.map((event) => socket.listenerCount(event))
						.join(),
				);
				if (secure) log(socket.authorized, socket.getPeerCertificate().subject.CN);
				socket.setTimeout(20, () => {
					log("timeout");
					socket.setTimeout(0);
					socket.write("again");
				});
				log(String((await once(socket, "data"))[0]));
				request.destroy();
				log("still open", !socket.destroyed);
				socket.destroy();
				await once(socket, "close");
			},
			async clientGivenUp(port) {
				const reason = new Error("given up");
				for (const [name, giveUp] of [
					["destroy", (request) => request.destroy()],
					["destroy with a reason", (request) => request.destroy(reason)],
					["abort", (request) => request.abort()],
				])
					for (const sent of [true, false]) {
						const request = ask(port, "plain");
						request.on("error", (error) => log("request error", error.message));
						if (sent) request.end();
						else request.flushHeaders();
						const socket = await new Promise((done) =>
							request.on(kind, (_, given) => {
								given.on("error", (error) => log("socket error", error.message));
								giveUp(request);
								log(name, sent, request.destroyed, given.destroyed);
								done(given);
							}),
						);
						if (!socket.destroyed) {
							socket.write("mine");
							log(String((await once(socket, "data"))[0]));
							socket.destroy();
						}
						await once(socket, "close");
					}
			},
			async clientLateWrite(port) {
				const moments = {
					listener: (act) => act(),
					microtask: (act) => Promise.resolve().then(act),
					tick: (act) => process.nextTick(act),
					later: (act) => setTimeout(act, 4),
				};
				for (const [moment, schedule] of Object.entries(moments))
					for (const action of ["write", "chunked write", "end"]) {
						const request = ask(port, "plain");
						if (action === "chunked write")
							request.setHeader("Transfer-Encoding", "chunked");
						const lines = [];
						request.on("close", () => lines.push("close"));
						request.flushHeaders();
						const socket = await new Promise((done) =>
							request.on(kind, (_, given) => {
								schedule(() => {
									if (action === "end") request.end();
									else
										lines.push(request.write("late", (error) => lines.push(error?.code)));
									lines.push(request.writableEnded);
								});
								done(given);
							}),
						);
						await later(12);
						log(moment, action, lines.join(), socket.destroyed);
						socket.destroy();
						await once(socket, "close");
					}
			},
			async clientUnheard(port) {
				const request = ask(port, "plain");
				const trace = [];
				for (const event of ["response", "error", "abort"])
					request.on(event, (value) => trace.push(`${event} ${value?.code}`));
				request.end();
				await once(request, "close");
				log(trace.join(), request.destroyed, request.socket.destroyed);
			},
			async clientRefused(port) {
				const request = ask(port, "refused");
				const outcome = Promise.race(
					["response", "connect", "upgrade"].map((event) =>
						once(request, event).then((values) => [event, ...values]),
					),
				);
				request.end();
				const [event, response, socket, head] = await outcome;
				let text = head?.toString() ?? "";
				if (socket) socket.on("data", (chunk) => (text += chunk));
				else response.on("data", (chunk) => (text += chunk));
				while (text.length < 4) await later(1);
				log(event, response.statusCode, text);
				(socket ?? request).destroy();
			},
			async clientThrows(port) {
				const uncaught = once(process, "uncaughtException");
				const request = ask(port, "plain");
				let socket;
				request.on(kind, (_, given) => {
					socket = given;
					throw new Error("listener failed");
				});
				request.end();
				log((await uncaught)[0].message, socket.destroyed);
				socket.write("still");
				log(String((await once(socket, "data"))[0]));
				socket.destroy();
			},
			async clientQueue(port) {
				const agent = new (secure ? https : http).Agent({
					keepAlive: true,
					maxSockets: 1,
				});
				const first = ask(port, "plain", { agent });
				const answered = [];
				const next = ["ordinary", "ordinary"].map(
					(path) =>
						new Promise((done) => {
							const request = ask(port, path, {
								agent,
								method: "GET",
								headers: {},
								path: `/${path}`,
							});
							request.on("response", (response) => {
								response.on("data", (chunk) => answered.push(String(chunk)));
								response.on("end", done);
							});
							request.end();
						}),
				);
				const count = (table) =>
					Object.values(table).reduce((sum, list) => sum + list.length, 0);
				first.on(kind, () =>
					log("in listener", count(agent.requests), agent.totalSocketCount),
				);
				first.end();
				log("queued", count(agent.requests));
				const [, socket] = await once(first, kind);
				await Promise.all(next);
				log(
					answered.join(),
					count(agent.sockets),
					count(agent.requests),
					agent.totalSocketCount,
				);
				agent.destroy();
				socket.write("mine");
				log(String((await once(socket, "data"))[0]));
				socket.destroy();
			},
			async clientSupplied(port) {
				const own = secure
					? tls.connect({
							port,
							host: "127.0.0.1",
							servername: "localhost",
							ca: readFileSync(`${fixtures}/localhost-cert.pem`),
						})
					: net.connect(port, "127.0.0.1");
				own.marked = "mine";
				const [, socket, head] = await granted(port, "split10", {
					createConnection: () => own,
				});
				log(socket === own, socket.marked, head.toString() || (await readable(socket)));
				socket.write("x");
				log(String((await once(socket, "data"))[0]));
				socket.destroy();

				let written = "";
				const duplex = new Duplex({
					read() {},
					write(chunk, _encoding, done) {
						if (written === "") {
							this.push(`${grant()}HE`);
							this.push("AD");
						}
						written += chunk;
						done();
					},
				});
				class OwnAgent extends (secure ? https : http).Agent {
					createConnection() {
						return duplex;
					}
				}
				const [, given, rest] = await granted(port, "plain", { agent: new OwnAgent() });
				log(given === duplex, given instanceof net.Socket, given.listenerCount("data"));
				let text = rest.toString();
				given.on("data", (chunk) => (text += chunk));
				while (text.length < 4) await later(1);
				given.end("tail");
				await once(given, "finish");
				log(text, written.endsWith("tail"));
			},
			async clientHalfClose(port) {
				const [, socket, head] = await granted(port, "halfclose", {
					allowHalfOpen: true,
				});
				let text = head.toString();
				socket.on("data", (chunk) => (text += chunk));
				await once(socket, "end");
				log(text);
				if (!socket.writableEnded) socket.end("after your end");
				await once(socket, "close");
			},
			async clientBulk(port) {
				const [, socket, head] = await granted(port, "bulk");
				socket.write(head);
				socket.pipe(socket);
				await once(socket, "close");
			},
		}).map(([name, run]) => [
			name,
			async () => {
				const { child, exited } = peer("serve");
				const [line] = await once(child.stdout, "data");
				await run(JSON.parse(line).port);
				child.stdin.end();
				log((await exited).split("\n").slice(1).join("\n"));
			},
		]),
	),
};

async function readable(socket) {
	while (socket.readableLength === 0) {
		socket.read(0);
		await later(1);
	}
	return String(socket.read());
}

function ask(port, target, options) {
	return (secure ? https : http).request({
		port,
		host: "127.0.0.1",
		servername: "localhost",
		ca: secure ? readFileSync(`${fixtures}/localhost-cert.pem`) : undefined,
		...(kind === "connect"
			? { method: "CONNECT", path: `${target}:443` }
			: { path: `/${target}`, headers: { Connection: "Upgrade", Upgrade: "lines" } }),
		...options,
	});
}

function granted(port, target, options) {
	const request = ask(port, target, options);
	const settled = Promise.race([
		once(request, kind === "connect" ? "connect" : "upgrade"),
		once(request, "error").then(([error]) => Promise.reject(error)),
	]);
	request.end();
	return settled;
}

scenarios[scenario]();
