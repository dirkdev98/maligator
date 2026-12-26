import assert from "node:assert/strict";
import { Agent, createServer, request } from "node:http";
import { createServer as createTcpServer } from "node:net";

const fetchJson = (...input) =>
	new Promise((resolve, reject) => {
		const outgoing = request(...input, (response) => {
			let body = "";
			response.on("data", (chunk) => {
				body += chunk.toString();
			});
			response.on("end", () => resolve(JSON.parse(body)));
			response.on("error", reject);
		});
		outgoing.on("error", reject);
		outgoing.end();
	});
async function withServer(host, run) {
	const server = createServer((incoming, response) =>
		response.end(
			JSON.stringify({
				method: incoming.method,
				path: incoming.url,
				host: incoming.headers.host,
			}),
		),
	);
	await new Promise((resolve) => server.listen({ port: 0, host }, resolve));
	try {
		await run(server.address().port);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}
function inspect(input) {
	const outgoing = request(input);
	outgoing.on("error", () => {});
	try {
		return { path: outgoing.path, host: outgoing.getHeader("Host") };
	} finally {
		outgoing.destroy();
	}
}

const cases = {
	async ipv6() {
		await withServer("::1", async (port) => {
			const result = await fetchJson(`http://[::1]:${port}/route?value=yes#ignored`);
			assert.deepEqual(result, {
				method: "GET",
				path: "/route?value=yes",
				host: `[::1]:${port}`,
			});
		});
	},
	async canonical() {
		const input = "http://BÜCHER.example/snow man/🦎?value=hello world#ignored";
		const expected = {
			path: "/snow%20man/%F0%9F%A6%8E?value=hello%20world",
			host: "xn--bcher-kva.example",
		};
		assert.deepEqual(inspect(input), expected);
		assert.deepEqual(inspect(new URL(input)), expected);
		assert.deepEqual(inspect("http://exa\tmple.example/line\npath"), {
			path: "/linepath",
			host: "example.example",
		});
	},
	async fields() {
		await withServer("127.0.0.1", async (port) => {
			const agent = new Agent({ keepAlive: true });
			const fieldsOf = (...input) =>
				new Promise((resolve, reject) => {
					const outgoing = request(...input, (response) => {
						response.resume();
						// The agent takes the connection back once the request has closed.
						outgoing.on("close", () => setImmediate(resolve, fields));
					});
					const { host, protocol, path, method, maxHeadersCount } = outgoing;
					const fields = { host, protocol, path, method, maxHeadersCount };
					outgoing.on("socket", () => {
						fields.reusedSocket = outgoing.reusedSocket;
					});
					outgoing.on("error", reject);
					outgoing.end();
				});
			const common = {
				host: "127.0.0.1",
				protocol: "http:",
				path: "/",
				method: "GET",
				maxHeadersCount: null,
			};
			assert.deepEqual(
				await fieldsOf(`http://127.0.0.1:${port}/a?b`, { method: "put", agent }),
				{ ...common, path: "/a?b", method: "PUT", reusedSocket: false },
			);
			assert.deepEqual(
				await fieldsOf({
					hostname: "127.0.0.1",
					host: "unused.example",
					port,
					agent,
					headers: { host: "named.example" },
				}),
				{ ...common, reusedSocket: true },
			);
			agent.destroy();
		});
		for (const [input, host] of [
			["http://[::1]:1/", "::1"],
			[{ port: 1 }, "localhost"],
			[{ host: "", port: 1 }, "localhost"],
		]) {
			const outgoing = request(input).on("error", () => {});
			assert.equal(outgoing.host, host);
			outgoing.destroy();
		}
		const options = {
			socketPath: "/never/there.sock",
			maxHeaderSize: 4096,
			insecureHTTPParser: false,
			joinDuplicateHeaders: true,
		};
		const outgoing = request(options).on("error", () => {});
		assert.deepEqual(
			Object.fromEntries(Object.keys(options).map((key) => [key, outgoing[key]])),
			options,
		);
		outgoing.destroy();
	},
	async overrides() {
		await withServer("127.0.0.1", async (port) => {
			const result = await fetchJson("http://unused.example/original#ignored", {
				hostname: "127.0.0.1",
				port,
				path: "/overridden?value=yes",
			});
			assert.deepEqual(result, {
				method: "GET",
				path: "/overridden?value=yes",
				host: `127.0.0.1:${port}`,
			});
			const query = await fetchJson(`http://127.0.0.1:${port}?value=yes#ignored`);
			assert.equal(query.path, "/?value=yes");
		});
	},
	async duplicates() {
		const server = createTcpServer((socket) => {
			socket.once("data", () => {
				socket.end(
					"HTTP/1.1 200 OK\r\nAge: 12\r\naGe: 18\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
				);
			});
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const agent = new Agent({ maxSockets: 1 });
		try {
			const readSocket = function () {
				return !!this.socket;
			};
			const requests = [
				[{}, readSocket, "12, 18"],
				[{ joinDuplicateHeaders: false }, true, "12, 18"],
				[{}, undefined, "12"],
				[{ joinDuplicateHeaders: true }, undefined, "12, 18"],
				[{ joinDuplicateHeaders: true }, false, "12"],
				[{}, readSocket, "12, 18"],
			];
			await Promise.all(
				requests.map(async ([options, override, expected]) => {
					const headers = await new Promise((resolve, reject) => {
						const outgoing = request(
							{
								host: "127.0.0.1",
								port: server.address().port,
								agent,
								...options,
							},
							(response) => {
								response.on("error", reject);
								response.on("end", () =>
									resolve([response.headers.age, response.rawHeaders]),
								);
								response.resume();
							},
						);
						assert.ok(Object.hasOwn(outgoing, "joinDuplicateHeaders"));
						if (typeof override === "function") {
							Object.defineProperty(outgoing, "joinDuplicateHeaders", { get: override });
						} else if (override !== undefined) {
							outgoing.joinDuplicateHeaders = override;
							outgoing.once("socket", () => {
								outgoing.joinDuplicateHeaders = !override;
							});
						}
						outgoing.on("error", reject);
						outgoing.end();
					});
					assert.deepEqual(headers, [
						expected,
						["Age", "12", "aGe", "18", "Content-Length", "0", "Connection", "close"],
					]);
				}),
			);
		} finally {
			agent.destroy();
			await new Promise((resolve) => server.close(resolve));
		}
		assert.throws(() => request({ joinDuplicateHeaders: "yes" }), {
			code: "ERR_INVALID_ARG_TYPE",
		});
	},
	async invalid() {
		for (const url of [
			"http://[bad]/",
			"http://localhost:65536/",
			"http://bad host/",
			"relative/path",
		]) {
			assert.throws(() => request(url), { code: "ERR_INVALID_URL" });
		}
	},
	async empty() {
		await withServer("localhost", async (port) => {
			const result = await fetchJson({ hostname: "", method: "", port });
			assert.deepEqual(result, { method: "GET", path: "/", host: `localhost:${port}` });
		});
	},
	async method() {
		for (const method of ["a@b", "GE T", "GET\r\n", "ü"]) {
			assert.throws(() => request({ method }), {
				name: "TypeError",
				code: "ERR_INVALID_HTTP_TOKEN",
				message: `Method must be a valid HTTP token ["${method}"]`,
			});
		}
	},
	async protocol() {
		for (const input of [
			"https://example.test/",
			new URL("https://example.test/"),
			{ protocol: "https:" },
		]) {
			assert.throws(() => request(input), {
				name: "TypeError",
				code: "ERR_INVALID_PROTOCOL",
				message: 'Protocol "https:" not supported. Expected "http:"',
			});
		}
	},
};
const selected = process.env.MAL_TEST_HTTP_URL_CASE;
if (selected) await cases[selected]();
else for (const run of Object.values(cases)) await run();
console.log("HTTP CLIENT URL PASS");
