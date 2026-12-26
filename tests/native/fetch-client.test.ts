import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fetch-client-"));
const exec = promisify(execFile);
const droppedConnections: Array<Promise<void>> = [];
let unfinishedResponse: ServerResponse | undefined;
let gzipBomb: Buffer | undefined;

const server = createServer((request, response) => {
	const chunks: Array<Buffer> = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => {
		const body = Buffer.concat(chunks).toString();
		const url = new URL(request.url ?? "/", "http://localhost");
		switch (url.pathname) {
			case "/redirect":
				response.writeHead(302, { location: "/text?from=redirect" }).end();
				return;
			case "/see-other":
				response.writeHead(303, { location: "/echo" }).end();
				return;
			case "/replay":
				response.writeHead(307, { location: "/echo" }).end();
				return;
			case "/loop":
				response.writeHead(301, { location: "/loop" }).end();
				return;
			case "/gzip":
				response
					.writeHead(200, { "content-encoding": "gzip" })
					.end(gzipSync("compressed ".repeat(1000)));
				return;
			case "/gzip-big":
				response
					.writeHead(200, { "content-encoding": "gzip" })
					.end(gzipSync("x".repeat(1_000_000)));
				return;
			case "/gzip-bomb":
				// 128 KiB that inflates to 128 MiB, left incomplete so only the reader paces it.
				gzipBomb ??= gzipSync(Buffer.alloc(128 * 1024 * 1024));
				response
					.writeHead(200, {
						"content-encoding": "gzip",
						"content-length": gzipBomb.length + 1,
					})
					.write(gzipBomb);
				return;
			case "/br":
				response
					.writeHead(200, { "content-encoding": "br" })
					.end(brotliCompressSync("brotli body"));
				return;
			case "/deflate":
				response
					.writeHead(200, { "content-encoding": "deflate" })
					.end(deflateSync("deflate body"));
				return;
			case "/zstd":
				response
					.writeHead(200, { "content-encoding": "zstd" })
					.end(Buffer.concat([zstdCompressSync("zstd "), zstdCompressSync("body")]));
				return;
			case "/slow":
				response.writeHead(200).write("partial");
				setTimeout(() => response.end("-done"), 5000);
				return;
			case "/big":
				response.writeHead(200).end("x".repeat(1_000_000));
				return;
			case "/unread":
				droppedConnections.push(
					new Promise((resolve) => {
						request.socket.once("close", resolve);
					}),
				);
				// Leave the response incomplete so the server can observe cancellation.
				response
					.writeHead(200, { "content-length": 1_000_000 })
					.write("x".repeat(256 * 1024));
				return;
			case "/unread-closed":
				void Promise.all(droppedConnections.splice(0)).then((closed) => {
					response.end(String(closed.length));
				});
				return;
			case "/unfinished":
				unfinishedResponse = response;
				response.writeHead(200).write("partial");
				return;
			case "/break-unfinished":
				unfinishedResponse?.destroy();
				response.end();
				return;
			case "/missing":
				response.writeHead(404, "Not Here").end("nope");
				return;
			case "/echo":
				response.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						method: request.method,
						body,
						custom: request.headers["x-custom"],
						type: request.headers["content-type"],
						encoding: request.headers["accept-encoding"],
					}),
				);
				return;
			default:
				response
					.writeHead(200, { "content-type": "text/plain" })
					.end(`text ${url.search}`);
		}
	});
});

const selfSignedServer = createHttpsServer(
	{
		cert: readFileSync("tests/fixtures/tls/self-signed-cert.pem"),
		key: readFileSync("tests/fixtures/tls/self-signed-key.pem"),
	},
	(_request, response) => response.end(),
);

// Accepts connections and never answers, not even a TLS handshake.
const stalledSockets: Array<Socket> = [];
const stalledServer = createNetServer((socket) => stalledSockets.push(socket));

const program = (
	base: string,
	selfSigned: string,
	stalled: string,
) => `const base = ${JSON.stringify(base)};
const selfSigned = ${JSON.stringify(selfSigned)};
const stalled = ${JSON.stringify(stalled)};
const collectGarbage = globalThis.__mal_collect_garbage ?? globalThis.gc;
switch (process.argv.at(-1)) {
case "unread-exit":
	console.log((await fetch(base + "/big")).status);
	break;
case "stalled-handshake": {
	const error = await fetch(stalled).then(() => null, (error) => error);
	const { name, code, message } = error.cause;
	console.log(JSON.stringify({ error: error.message, name, code, message, keys: Object.keys(error.cause) }));
	break;
}
case "delayed-read": {
	const body = (await fetch(base + "/big")).body;
	await new Promise((resolve) => setTimeout(resolve, 100));
	collectGarbage();
	const text = await new Response(body).text();
	if (text !== "x".repeat(1_000_000)) throw new Error("response body changed");
	console.log(text.length);
	break;
}
case "delayed-gzip-read": {
	const body = (await fetch(base + "/gzip-big")).body;
	await new Promise((resolve) => setTimeout(resolve, 100));
	collectGarbage();
	console.log((await new Response(body).text()).length);
	break;
}
case "gzip-bomb": {
	const before = process.memoryUsage().rss;
	const reader = (await fetch(base + "/gzip-bomb")).body.getReader();
	await reader.read();
	await new Promise((resolve) => setTimeout(resolve, 300));
	const grown = process.memoryUsage().rss - before;
	await reader.cancel();
	console.log(Math.round(grown / 1048576));
	break;
}
case "unread-collected":
	for (let i = 0; i < 3; i++) {
		await dropUnreadResponse();
	}
	// The last response can still be a conservative stack root in this turn.
	await new Promise((resolve) => setTimeout(resolve, 0));
	collectGarbage();
	console.log(await (await fetch(base + "/unread-closed")).text());
	break;
case "closed-watched": {
	const outcome = await watchClosed();
	await new Promise((resolve) => setTimeout(resolve, 0));
	collectGarbage();
	await fetch(base + "/break-unfinished");
	console.log(await outcome.closed);
	break;
}
default:
	await exerciseFetch();
}

// Only the reaction on \`closed\` outlives this call, not the reader or its stream.
async function watchClosed() {
	const reader = (await fetch(base + "/unfinished")).body.getReader();
	await reader.read();
	return { closed: reader.closed.then(() => "closed", (error) => error.name) };
}

async function dropUnreadResponse() {
	const response = await fetch(base + "/unread");
	if (response.status !== 200) throw new Error("unexpected status " + response.status);
}

async function exerciseFetch() {
const settle = (promise) => promise.then(
	(value) => value,
	(error) => ({ error: error.name, message: error.message, cause: error.cause?.message, code: error.cause?.code }),
);
const results = {};
let r = await fetch(base + "/text?a=1");
results.text = { status: r.status, body: await r.text(), type: r.headers.get("content-type"), url: r.url, redirected: r.redirected };
r = await fetch(base + "/echo", { method: "POST", body: "hello", headers: { "x-custom": "c" } });
results.post = await r.json();
r = await fetch(base + "/redirect");
results.redirect = { status: r.status, body: await r.text(), url: r.url, redirected: r.redirected };
r = await fetch(base + "/see-other", { method: "POST", body: "x" });
results.seeOther = (await r.json()).method;
const replayable = new Request(base + "/replay", { method: "POST", body: "before and after" });
r = await fetch(replayable.clone());
results.replayedUpload = (await r.json()).body;
r = await fetch(base + "/redirect", { redirect: "manual" });
results.manual = { status: r.status, location: r.headers.get("location") };
results.redirectError = await settle(fetch(base + "/redirect", { redirect: "error" }));
results.loop = await settle(fetch(base + "/loop"));
results.gzip = (await (await fetch(base + "/gzip")).text()).length;
results.br = await (await fetch(base + "/br")).text();
results.deflate = await (await fetch(base + "/deflate")).text();
results.zstd = await (await fetch(base + "/zstd")).text();
r = await fetch(base + "/missing");
results.missing = { status: r.status, statusText: r.statusText, ok: r.ok, body: await r.text() };
r = await fetch(base + "/text", { method: "HEAD" });
results.head = { status: r.status, body: r.body };
results.big = (await (await fetch(base + "/big")).arrayBuffer()).byteLength;
const controller = new AbortController();
r = await fetch(base + "/slow", { signal: controller.signal });
const reading = settle(r.text());
controller.abort();
results.abort = (await reading).error;
const upload = new ReadableStream({
	start(c) {
		c.enqueue(new TextEncoder().encode("streamed "));
		c.enqueue(new TextEncoder().encode("upload"));
		c.close();
	},
});
r = await fetch(base + "/echo", { method: "POST", body: upload, duplex: "half" });
results.upload = (await r.json()).body;
const unreplayable = new ReadableStream({
	start(c) {
		c.enqueue(new Uint8Array([0x61]));
		c.close();
	},
});
results.unreplayableRedirect = await settle(fetch(base + "/redirect", {
	method: "POST", body: unreplayable, duplex: "half",
}));
results.refused = await settle(fetch("http://127.0.0.1:1/"));
results.scheme = await settle(fetch("ftp://example/"));
results.selfSigned = await settle(fetch(selfSigned));
r = await fetch("data:text/plain;base64,aGVsbG8=");
results.data = { status: r.status, type: r.headers.get("content-type"), body: await r.text() };
console.log(JSON.stringify(results));
}
`;

let results: Record<string, unknown>;
// Collecting at every safepoint shows the requests keep their promises, streams and
// signals alive while the socket works.
let stressResults: Record<string, unknown>;
let invocation: ReturnType<typeof resolveHarnessExecutionInvocation>;
let stalledPort: number;

beforeAll(async () => {
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	await new Promise<void>((resolve) => {
		selfSignedServer.listen(0, "127.0.0.1", resolve);
	});
	await new Promise<void>((resolve) => {
		stalledServer.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	const { port: securePort } = selfSignedServer.address() as AddressInfo;
	stalledPort = (stalledServer.address() as AddressInfo).port;
	const fixture = path.join(outDir, "fetch-client.mjs");
	writeFileSync(
		fixture,
		program(
			`http://127.0.0.1:${port}`,
			`https://127.0.0.1:${securePort}/`,
			`https://127.0.0.1:${stalledPort}/`,
		),
	);
	const binary = buildNativeBinary({
		fixture,
		name: "fetch-client",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({
			engine: { eval: false },
		}),
	});
	invocation = resolveHarnessExecutionInvocation(binary);
	const run = async (env: NodeJS.ProcessEnv) =>
		JSON.parse(
			(
				await exec(invocation.executable, invocation.args, {
					encoding: "utf8",
					env: { ...process.env, ...env },
					timeout: 240_000,
				})
			).stdout,
		) as Record<string, unknown>;
	results = await run({});
	stressResults = await run(STRESS_ENV);
}, 600_000);

afterAll(() => {
	server.closeAllConnections();
	server.close();
	selfSignedServer.close();
	for (const socket of stalledSockets) socket.destroy();
	stalledServer.close();
	rmSync(outDir, { recursive: true, force: true });
});

describe("fetch over the native HTTP client", () => {
	it("reads a response's status, headers, body and URL", () => {
		expect(results.text).toEqual({
			status: 200,
			body: "text ?a=1",
			type: "text/plain",
			url: expect.stringMatching(/\/text\?a=1$/) as unknown,
			redirected: false,
		});
	});

	it("sends the method, body and headers, with default content negotiation", () => {
		const { encoding, ...post } = results.post as { encoding: string };
		expect(post).toEqual({
			method: "POST",
			body: "hello",
			custom: "c",
			type: "text/plain;charset=UTF-8",
		});
		expect(
			encoding
				.split(",")
				.map((token) => token.trim())
				.sort(),
		).toEqual(["deflate", "gzip"]);
	});

	it("follows redirects and reports the final URL", () => {
		expect(results.redirect).toEqual({
			status: 200,
			body: "text ?from=redirect",
			url: expect.stringMatching(/\/text\?from=redirect$/) as unknown,
			redirected: true,
		});
		expect(results.seeOther).toBe("GET");
	});

	it("returns a manual redirect and rejects an unwanted or endless one", () => {
		expect(results.manual).toEqual({ status: 302, location: "/text?from=redirect" });
		expect(results.redirectError).toMatchObject({
			error: "TypeError",
			cause: expect.stringMatching(/unexpected.*redirect/i) as unknown,
		});
		expect(results.loop).toMatchObject({
			error: "TypeError",
			cause: expect.stringMatching(
				/redirect.*(?:count|limit)|too many redirects/i,
			) as unknown,
		});
	});

	it.each([
		["gzip", "compressed ".repeat(1000).length],
		["br", "brotli body"],
		["deflate", "deflate body"],
		["zstd", "zstd body"],
	])("decodes %s response bodies", (encoding, expected) => {
		expect(results[encoding]).toBe(expected);
	});

	it("resolves error statuses and gives HEAD a null body", () => {
		expect(results.missing).toEqual({
			status: 404,
			statusText: "Not Here",
			ok: false,
			body: "nope",
		});
		expect(results.head).toEqual({ status: 200, body: null });
	});

	it("streams a large body and a request body", () => {
		expect(results.big).toBe(1_000_000);
		expect(results.upload).toBe("streamed upload");
	});

	it("rejects a 302 redirect when the POST body has no replayable source", () => {
		expect(results.unreplayableRedirect).toMatchObject({ error: "TypeError" });
	});

	it("replays a cloned Request's byte source through a 307 redirect", () => {
		expect(results.replayedUpload).toBe("before and after");
	});

	it("aborts a body in progress with the signal's reason", () => {
		expect(results.abort).toBe("AbortError");
	});

	it("rejects network failures and unknown schemes with a cause", () => {
		expect(results.refused).toMatchObject({
			error: "TypeError",
			cause: expect.stringMatching(/\S/) as unknown,
		});
		expect(results.scheme).toMatchObject({
			error: "TypeError",
			cause: expect.stringMatching(/\bscheme\b/i) as unknown,
		});
	});

	it("rejects an untrusted certificate with OpenSSL's verify code and Node's text", () => {
		expect(results.selfSigned).toEqual({
			error: "TypeError",
			message: "fetch failed",
			cause:
				"self-signed certificate; if the root CA is installed locally, try running Node.js with --use-system-ca",
			code: "DEPTH_ZERO_SELF_SIGNED_CERT",
		});
	});

	it("answers data: URLs without a request", () => {
		expect(results.data).toEqual({ status: 200, type: "text/plain", body: "hello" });
	});

	it("behaves the same when the collector runs at every safepoint", () => {
		expect(stressResults).toEqual(results);
	});

	it("fails a stalled TLS handshake with undici's connect timeout", async () => {
		const { stdout } = await exec(
			invocation.executable,
			[...invocation.args, "stalled-handshake"],
			{
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(30_000, process.env),
			},
		);
		const { keys, ...error } = JSON.parse(stdout) as { keys: Array<string> };
		expect(error).toEqual({
			error: "fetch failed",
			name: "ConnectTimeoutError",
			code: "UND_ERR_CONNECT_TIMEOUT",
			message: `Connect Timeout Error (attempted address: 127.0.0.1:${stalledPort}, timeout: 10000ms)`,
		});
		expect(keys.sort()).toEqual(["code", "name"]);
	}, 60_000);

	it("inflates a compressed body only as fast as it is read", async () => {
		const { stdout } = await exec(
			invocation.executable,
			[...invocation.args, "gzip-bomb"],
			{
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(10_000, process.env),
			},
		);
		// Inflating each network read as it arrives grows by the whole 128 MiB.
		expect(stdout.trim()).toMatch(/^-?\d+$/);
		expect(Number(stdout)).toBeLessThan(16);
	});

	it("releases unread responses and keeps a body that is still observed", async () => {
		for (const gc of [{}, STRESS_ENV]) {
			const env = { ...process.env, ...gc, MAL_HOST_GC: "1" };
			for (const [mode, expected] of [
				["unread-exit", "200"],
				["delayed-read", "1000000"],
				["delayed-gzip-read", "1000000"],
				["unread-collected", "3"],
				["closed-watched", "TypeError"],
			] as const) {
				const { stdout } = await exec(invocation.executable, [...invocation.args, mode], {
					encoding: "utf8",
					env,
					timeout: scaledNativeRunTimeoutMs(10_000, env),
				});
				expect(stdout.trim(), mode).toBe(expected);
			}
		}
	});
});
