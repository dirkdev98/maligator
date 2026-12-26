import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, createSecureServer } from "node:http2";
import type { Http2ServerRequest, Http2ServerResponse, Http2Session } from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fetch-http2-"));
const exec = promisify(execFile);
const credentials = {
	cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
	key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
};

const sessions = new WeakMap<Http2Session, number>();
let sessionCount = 0;
let refusals = 0;

function describeRequest(request: Http2ServerRequest, body: Buffer) {
	const session = request.stream.session;
	if (session && !sessions.has(session)) sessions.set(session, ++sessionCount);
	return {
		version: request.httpVersion,
		session: session ? sessions.get(session) : null,
		method: request.method,
		authority: request.headers[":authority"],
		scheme: request.headers[":scheme"],
		path: request.headers[":path"],
		custom: request.headers["x-custom"] ?? null,
		authorization: request.headers.authorization ?? null,
		connection: request.headers.connection ?? null,
		contentLength: request.headers["content-length"] ?? null,
		bodyLength: body.length,
		bodyHash: createHash("sha256").update(body).digest("hex").slice(0, 16),
	};
}

function serve(request: Http2ServerRequest, response: Http2ServerResponse, body: Buffer) {
	switch (request.url.split("?")[0]) {
		case "/big":
			response.end(Buffer.alloc(3_000_000, "y"));
			return;
		case "/empty":
			response.writeHead(204).end();
			return;
		case "/reset":
			request.stream.close(constants.NGHTTP2_INTERNAL_ERROR);
			return;
		case "/refuse-once":
			if (refusals++ === 0) request.stream.close(constants.NGHTTP2_REFUSED_STREAM);
			else response.end("second attempt");
			return;
		case "/trailers":
			response.writeHead(200, { trailer: "x-done" });
			response.write("before trailers");
			response.addTrailers({ "x-done": "1" });
			response.end();
			return;
		case "/slow":
			response.writeHead(200).write("partial");
			setTimeout(() => response.end("-done"), 5000);
			return;
		default:
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(describeRequest(request, body)));
	}
}

const server = createSecureServer(credentials, (request, response) => {
	const chunks: Array<Buffer> = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => serve(request, response, Buffer.concat(chunks)));
});
const legacy = createHttpsServer(credentials, (request, response) => {
	response.end(`HTTP/${request.httpVersion}`);
});

const upload = "z".repeat(300_000);
const program = (
	base: string,
	legacyBase: string,
) => `const base = ${JSON.stringify(base)};
const settle = (promise) => promise.then(
	(value) => value,
	(error) => ({ error: error.name, errorCause: error.cause instanceof Error, cause: error.cause?.message }),
);
const results = {};
let r = await fetch(base + "/describe?first", {
	headers: { "x-custom": "c", authorization: "Bearer secret" },
});
results.first = await r.json();
results.parallel = await Promise.all(Array.from({ length: 20 }, (_, i) =>
	fetch(base + "/describe?n=" + i).then((response) => response.json())));
r = await fetch(base + "/describe", { method: "POST", body: ${JSON.stringify(upload)} });
results.upload = await r.json();
const stream = new ReadableStream({
	start(controller) {
		controller.enqueue(new TextEncoder().encode("streamed "));
		controller.enqueue(new TextEncoder().encode("upload"));
		controller.close();
	},
});
r = await fetch(base + "/describe", { method: "PUT", body: stream, duplex: "half" });
results.streamed = await r.json();
results.big = (await (await fetch(base + "/big")).arrayBuffer()).byteLength;
r = await fetch(base + "/empty");
results.empty = { status: r.status, body: r.body };
r = await fetch(base + "/describe", { method: "HEAD" });
results.head = { status: r.status, body: r.body };
results.reset = await settle(fetch(base + "/reset"));
results.refused = await settle(fetch(base + "/refuse-once").then((response) => response.text()));
results.trailers = await (await fetch(base + "/trailers")).text();
const controller = new AbortController();
r = await fetch(base + "/slow", { signal: controller.signal });
const reading = settle(r.text());
controller.abort();
results.abort = (await reading).error;
results.afterAbort = await (await fetch(base + "/describe?after")).json();
results.legacy = await (await fetch(${JSON.stringify(legacyBase)})).text();
console.log(JSON.stringify(results));
`;

const listen = (target: {
	listen(port: number, host: string, ready: () => void): unknown;
}) =>
	new Promise<void>((ready) => {
		target.listen(0, "127.0.0.1", ready);
	});

interface Description {
	session: number;
	path: string;
}

let runs: Array<Record<string, unknown> & { first: Description }>;

beforeAll(async () => {
	await listen(server);
	await listen(legacy);
	const port = (server.address() as AddressInfo).port;
	const legacyPort = (legacy.address() as AddressInfo).port;
	const fixture = path.join(outDir, "fetch-http2.mjs");
	writeFileSync(
		fixture,
		program(`https://localhost:${port}`, `https://localhost:${legacyPort}/`),
	);
	const binary = buildNativeBinary({
		fixture,
		name: "fetch-http2",
		mainFile: HOST_MAIN,
		outDir,
	});
	const invocation = resolveHarnessExecutionInvocation(binary);
	const run = async (env: NodeJS.ProcessEnv) => {
		refusals = 0;
		const { stdout } = await exec(invocation.executable, invocation.args, {
			encoding: "utf8",
			env: {
				...process.env,
				...env,
				NODE_EXTRA_CA_CERTS: path.resolve("tests/fixtures/tls/localhost-cert.pem"),
			},
			timeout: 240_000,
		});
		return JSON.parse(stdout) as Record<string, unknown> & { first: Description };
	};
	// Collecting at every safepoint shows streams keep their exchanges alive.
	runs = [await run({}), await run(STRESS_ENV)];
}, 600_000);

afterAll(() => {
	server.close();
	legacy.closeAllConnections();
	legacy.close();
	rmSync(outDir, { recursive: true, force: true });
});

describe.each([0, 1])("fetch over HTTP/2 (run %i)", (index) => {
	const results = () => runs[index]!;

	it("negotiates h2 and sends the request as pseudo-headers without connection fields", () => {
		expect(results().first).toMatchObject({
			version: "2.0",
			method: "GET",
			authority: expect.stringMatching(/^localhost:\d+$/) as unknown,
			scheme: "https",
			path: "/describe?first",
			custom: "c",
			authorization: "Bearer secret",
			connection: null,
			contentLength: null,
		});
	});

	it("multiplexes concurrent requests over the pooled connection", () => {
		const parallel = results().parallel as Array<Description>;
		expect(parallel.map((entry) => entry.path)).toEqual(
			Array.from({ length: 20 }, (_, i) => `/describe?n=${i}`),
		);
		expect(new Set(parallel.map((entry) => entry.session))).toEqual(
			new Set([results().first.session]),
		);
	});

	it("uploads bodies beyond the peer's flow-control window", () => {
		expect(results().upload).toMatchObject({
			method: "POST",
			contentLength: String(upload.length),
			bodyLength: upload.length,
			bodyHash: createHash("sha256").update(upload).digest("hex").slice(0, 16),
		});
		expect(results().streamed).toMatchObject({
			method: "PUT",
			contentLength: null,
			bodyLength: "streamed upload".length,
		});
	});

	it("reads responses larger than its own receive window", () => {
		expect(results().big).toBe(3_000_000);
	});

	it("ends a response body at its trailers", () => {
		expect(results().trailers).toBe("before trailers");
	});

	it("completes responses that end with their head", () => {
		expect(results().empty).toEqual({ status: 204, body: null });
		expect(results().head).toEqual({ status: 200, body: null });
	});

	it("rejects a reset stream and replays a refused one", () => {
		expect(results().reset).toEqual({
			error: "TypeError",
			errorCause: true,
			cause: expect.stringMatching(/\bcode\s+2\b/i) as unknown,
		});
		expect(results().refused).toBe("second attempt");
	});

	it("cancels an aborted stream and keeps the connection usable", () => {
		expect(results().abort).toBe("AbortError");
		expect(results().afterAbort).toMatchObject({
			version: "2.0",
			session: results().first.session,
		});
	});

	it("falls back to HTTP/1.1 when the server does not offer h2", () => {
		expect(results().legacy).toBe("HTTP/1.1");
	});
});
