import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { connect, constants, createSecureServer, sensitiveHeaders } from "node:http2";
import type {
	ClientHttp2Session,
	ClientHttp2Stream,
	Http2Session,
	IncomingHttpHeaders,
	IncomingHttpStatusHeader,
	OutgoingHttpHeaders,
	ServerHttp2Stream,
} from "node:http2";
import { Agent, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-http2-"));
const exec = promisify(execFile);
const tls = (name: string) => path.resolve("tests/fixtures/tls", name);
const credentials = {
	cert: readFileSync(tls("localhost-server-cert.pem")),
	key: readFileSync(tls("localhost-server-key.pem")),
};
const ca = readFileSync(tls("localhost-cert.pem"));
const digest = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const fieldsOf = (headers: IncomingHttpHeaders) =>
	Object.fromEntries(Object.entries(headers));

function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
	const chunks: Array<Buffer> = [];
	stream.on("data", (chunk: Buffer) => chunks.push(chunk));
	return new Promise((resolve, reject) => {
		stream.on("end", () => resolve(Buffer.concat(chunks)));
		stream.on("error", reject);
	});
}

const sessionIds = new WeakMap<Http2Session, number>();
let sessionCount = 0;
let slowStream: { rstCode: number | undefined; aborted: boolean } | undefined;

function respondWithRequest(stream: ServerHttp2Stream, headers: IncomingHttpHeaders) {
	const session = stream.session!;
	if (!sessionIds.has(session)) sessionIds.set(session, ++sessionCount);
	let trailers: IncomingHttpHeaders | undefined;
	stream.on("trailers", (fields: IncomingHttpHeaders) => (trailers = fieldsOf(fields)));
	void collect(stream).then((body) => {
		stream.respond({
			"content-type": "application/json",
			"set-cookie": ["a=1", "b=2"],
			"x-multi": ["x", "y"],
		});
		stream.end(
			JSON.stringify({
				session: sessionIds.get(session),
				method: headers[":method"],
				authority: headers[":authority"],
				scheme: headers[":scheme"],
				path: headers[":path"],
				custom: headers["x-custom"] ?? null,
				sensitive: (headers as Record<symbol, unknown>)[sensitiveHeaders],
				length: body.length,
				hash: digest(body),
				trailers,
			}),
		);
	});
}

const server = createSecureServer(credentials);
server.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
	stream.on("error", () => {});
	switch (headers[":path"]?.split("?")[0]) {
		case "/describe":
			respondWithRequest(stream, headers);
			return;
		case "/big":
			stream.respond();
			stream.end(Buffer.alloc(3_000_000, "y"));
			return;
		case "/trailers":
			stream.respond({}, { waitForTrailers: true });
			stream.on("wantTrailers", () => stream.sendTrailers({ "x-checksum": "ok" }));
			stream.end("with trailers");
			return;
		case "/early-hints":
			stream.additionalHeaders({ ":status": 103, link: "</style.css>; rel=preload" });
			stream.respond();
			stream.end("hinted");
			return;
		case "/push":
			stream.pushStream({ ":path": "/pushed.js" }, (error, pushed) => {
				pushed.respond({ "x-pushed": "yes" });
				pushed.end("pushed body");
			});
			stream.respond();
			stream.end("page");
			return;
		case "/reset":
			stream.close(constants.NGHTTP2_INTERNAL_ERROR);
			return;
		case "/slow":
			stream.respond();
			stream.write("partial");
			stream.on("close", () => {
				slowStream = { rstCode: stream.rstCode, aborted: stream.aborted };
			});
			return;
		case "/observed":
			stream.respond();
			stream.end(JSON.stringify({ slow: slowStream }));
			return;
		case "/goaway":
			stream.respond();
			stream.end("bye", () => stream.session?.goaway(constants.NGHTTP2_NO_ERROR));
			return;
		default:
			stream.respond({ ":status": 404 });
			stream.end();
	}
});

let binary: string;

async function runClient(env: NodeJS.ProcessEnv) {
	const port = (server.address() as AddressInfo).port;
	const invocation = resolveHarnessExecutionInvocation(binary);
	const { stdout } = await exec(
		invocation.executable,
		[
			...invocation.args,
			"client",
			`https://localhost:${port}`,
			tls("localhost-cert.pem"),
		],
		{ encoding: "utf8", env: { ...process.env, ...env }, timeout: 240_000 },
	);
	return JSON.parse(stdout) as Record<string, unknown>;
}

interface Exchange {
	status: number | undefined;
	head: IncomingHttpHeaders;
	body: Buffer;
	trailers: IncomingHttpHeaders | undefined;
}

async function exchange(
	session: ClientHttp2Session,
	headers: OutgoingHttpHeaders,
	body?: Buffer | string,
): Promise<Exchange> {
	const stream = session.request(headers, { endStream: body === undefined });
	let trailers: IncomingHttpHeaders | undefined;
	stream.on("trailers", (fields: IncomingHttpHeaders) => (trailers = fieldsOf(fields)));
	const head = new Promise<IncomingHttpHeaders & IncomingHttpStatusHeader>((resolve) => {
		stream.on("response", resolve);
	});
	if (body !== undefined) stream.end(body);
	const [response, data] = await Promise.all([head, collect(stream)]);
	return { status: response[":status"], head: { ...response }, body: data, trailers };
}

async function runServer(env: NodeJS.ProcessEnv) {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const served = path.join(outDir, "served.txt");
	writeFileSync(served, "served from disk\n");
	const child = spawn(
		invocation.executable,
		[
			...invocation.args,
			"server",
			tls("localhost-server-key.pem"),
			tls("localhost-server-cert.pem"),
			served,
		],
		{ env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] },
	);
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const ports = JSON.parse((await lines.next()).value as string) as {
		plain: number;
		secure: number;
		rejectUnknown: number;
		handleUnknown: number;
		invalidTimeout?: string;
	};
	const results: Record<string, unknown> = {};

	const plain = connect(`http://127.0.0.1:${ports.plain}`);
	const upload = Buffer.alloc(3_000_000, "u");
	const echo = plain.request(
		{
			":method": "POST",
			":path": "/echo",
			"x-custom": "c",
			authorization: "Bearer secret",
		},
		{ waitForTrailers: true },
	);
	echo.on("wantTrailers", () => echo.sendTrailers({ "x-client-trailer": "sent" }));
	let echoTrailers: IncomingHttpHeaders | undefined;
	echo.on("trailers", (fields: IncomingHttpHeaders) => (echoTrailers = fieldsOf(fields)));
	const echoHead = new Promise<IncomingHttpHeaders>((resolve) => {
		echo.on("response", resolve);
	});
	echo.end(upload);
	const [echoResponse, echoBody] = await Promise.all([echoHead, collect(echo)]);
	results.echo = {
		setCookie: echoResponse["set-cookie"],
		server: JSON.parse(echoBody.toString()) as unknown,
		trailers: echoTrailers,
	};
	results.uploadHash = digest(upload);
	results.big = (await exchange(plain, { ":path": "/big" })).body.length;

	const pushed = new Promise<Record<string, unknown>>((resolve) => {
		plain.once("stream", (stream: ClientHttp2Stream, headers: IncomingHttpHeaders) => {
			void collect(stream).then((body) =>
				resolve({ path: headers[":path"], body: body.toString() }),
			);
		});
	});
	const page = await exchange(plain, { ":path": "/push" });
	results.push = { page: page.body.toString(), pushed: await pushed };
	const file = await exchange(plain, { ":path": "/file" });
	results.file = {
		status: file.status,
		length: file.head["content-length"],
		size: file.head["x-size"],
		type: file.head["content-type"],
		body: file.body.toString(),
	};
	const missing = await exchange(plain, { ":path": "/missing-file" });
	results.missing = { status: missing.status, body: missing.body.toString() };
	const head = await exchange(plain, { ":method": "HEAD", ":path": "/head" });
	results.head = {
		status: head.status,
		length: head.head["content-length"],
		body: head.body.length,
	};
	const empty = await exchange(plain, { ":path": "/empty" });
	results.empty = { status: empty.status, body: empty.body.length };
	const reset = plain.request({ ":path": "/reset" });
	reset.resume();
	results.reset = await new Promise((resolve) => {
		reset.on("error", (error: NodeJS.ErrnoException) =>
			resolve({ code: error.code, rstCode: reset.rstCode }),
		);
	});

	const secure = connect(`https://localhost:${ports.secure}`, { ca });
	const compat = await exchange(
		secure,
		{ ":method": "POST", ":path": "/compat", "x-custom": "compat" },
		"compat body",
	);
	results.compat = {
		status: compat.status,
		setCookie: compat.head["set-cookie"],
		echo: compat.head["x-echo"],
		trailers: compat.trailers,
		body: JSON.parse(compat.body.toString()) as unknown,
	};
	const compatPushed = new Promise<Record<string, unknown>>((resolve) => {
		secure.once("stream", (stream: ClientHttp2Stream, headers: IncomingHttpHeaders) => {
			let type: unknown;
			stream.on("push", (fields: IncomingHttpHeaders) => (type = fields["content-type"]));
			void collect(stream).then((body) =>
				resolve({ path: headers[":path"], type, body: body.toString() }),
			);
		});
	});
	const compatPage = await exchange(secure, { ":path": "/compat-push" });
	results.compatPush = { page: compatPage.body.toString(), pushed: await compatPushed };
	const waiting = secure.request(
		{ ":method": "POST", ":path": "/continue", expect: "100-continue" },
		{ endStream: false },
	);
	waiting.on("continue", () => waiting.end("after continue"));
	results.continue = (await collect(waiting)).toString();

	// The secure server also answers HTTP/1.1 clients, over one kept-alive connection.
	const agent = new Agent({ ca, keepAlive: true, maxSockets: 1 });
	const http1 = (
		method: string,
		requestPath: string,
		write: (request: ReturnType<typeof httpsRequest>) => void,
		headers: Record<string, string> = {},
	) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const request = httpsRequest(
				{
					host: "localhost",
					port: ports.secure,
					method,
					path: requestPath,
					agent,
					headers,
				},
				(response: IncomingMessage) => {
					void collect(response).then((body) =>
						resolve({
							status: response.statusCode,
							version: response.httpVersion,
							setCookie: response.headers["set-cookie"],
							echo: response.headers["x-echo"],
							trailers: { ...response.trailers },
							reused: request.reusedSocket,
							body: body.toString(),
						}),
					);
				},
			);
			request.on("error", reject);
			write(request);
		});
	results.http1 = await http1(
		"POST",
		"/compat",
		(request) => {
			request.write("chunked ");
			request.end("upload");
		},
		{ "x-custom": "h1" },
	);
	results.http1Continue = await http1(
		"POST",
		"/continue",
		(request) => request.on("continue", () => request.end("after continue")),
		{ expect: "100-continue", "content-length": String("after continue".length) },
	);
	agent.destroy();

	results.invalidTimeout = ports.invalidTimeout;
	results.rejectUnknown = (
		await collect(tlsConnect({ host: "localhost", port: ports.rejectUnknown, ca }))
	).toString();
	results.handleUnknown = (
		await collect(tlsConnect({ host: "localhost", port: ports.handleUnknown, ca }))
	).toString();

	await exchange(plain, { ":path": "/shutdown" });
	plain.close();
	secure.close();
	const [code] = (await once(child, "exit")) as [number | null];
	const rest: Array<string> = [];
	for await (const line of { [Symbol.asyncIterator]: () => lines }) rest.push(line);
	results.exit = { code, output: rest };
	return results;
}

let clientRuns: Array<Record<string, unknown>>;
let serverRuns: Array<Record<string, unknown>>;

beforeAll(async () => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	binary = buildNativeBinary({
		fixture: "tests/fixtures/node-http2/driver.ts",
		name: "node-http2",
		mainFile: HOST_MAIN,
		outDir,
	});
	// Collecting at every safepoint shows sessions and streams keep their exchanges alive.
	clientRuns = [await runClient({}), await runClient(STRESS_ENV)];
	serverRuns = [await runServer({}), await runServer(STRESS_ENV)];
}, 600_000);

afterAll(() => {
	server.close();
	rmSync(outDir, { recursive: true, force: true });
});

describe.each([0, 1])("node:http2 client against Node (run %i)", (index) => {
	const results = () => clientRuns[index]!;
	const first = () => results().first as { server: { session: number } };

	it("negotiates h2 over TLS", () => {
		expect(results().connection).toEqual({ alpn: "h2", encrypted: true, type: 1 });
	});

	it("sends pseudo-headers from the authority and marks credentials never-indexed", () => {
		expect(results().first).toMatchObject({
			status: 200,
			setCookie: ["a=1", "b=2"],
			multi: "x, y",
			server: {
				method: "GET",
				authority: expect.stringMatching(/^localhost:\d+$/) as unknown,
				scheme: "https",
				path: "/describe?first",
				custom: "c",
				sensitive: ["authorization"],
				length: 0,
			},
		});
	});

	it("multiplexes concurrent requests over one session", () => {
		const parallel = results().parallel as Array<{ session: number; path: string }>;
		expect(parallel.map((entry) => entry.path)).toEqual(
			Array.from({ length: 20 }, (_, i) => `/describe?n=${i}`),
		);
		expect(new Set(parallel.map((entry) => entry.session))).toEqual(
			new Set([first().server.session]),
		);
	});

	it("uploads bodies beyond the peer's flow-control window", () => {
		expect(results().upload).toMatchObject({
			method: "POST",
			length: 300_000,
			hash: digest(Buffer.alloc(300_000, "u")),
		});
	});

	it("sends request trailers when waitForTrailers is set", () => {
		expect(results().clientTrailers).toMatchObject({
			length: "trailing".length,
			trailers: { "x-client-trailer": "sent" },
		});
	});

	it("reads responses larger than its receive window", () => {
		expect(results().big).toBe(3_000_000);
	});

	it("reports response trailers and informational heads", () => {
		expect(results().trailers).toEqual({
			body: "with trailers",
			trailers: { "x-checksum": "ok" },
		});
		expect(results().earlyHints).toEqual({ infos: [103], status: 200 });
	});

	it("accepts server pushes through the session's stream event", () => {
		expect(results().push).toEqual({
			page: "page",
			pushes: [{ path: "/pushed.js", marker: "yes", body: "pushed body" }],
		});
	});

	it("fails a stream the server resets", () => {
		expect(results().reset).toMatchObject({
			code: "ERR_HTTP2_STREAM_ERROR",
			rstCode: constants.NGHTTP2_INTERNAL_ERROR,
		});
	});

	it("cancels a stream when its signal aborts", () => {
		expect(results().abort).toEqual({
			name: "AbortError",
			rstCode: constants.NGHTTP2_CANCEL,
		});
		expect(results().observed).toEqual({
			slow: { rstCode: constants.NGHTTP2_CANCEL, aborted: true },
		});
	});

	it("round-trips pings and acknowledges new settings", () => {
		expect(results().ping).toEqual({
			error: null,
			duration: "number",
			payload: "12345678",
		});
		expect(results().settings).toEqual({ error: null, initialWindowSize: 100_000 });
	});

	it("closes after the server's GOAWAY", () => {
		expect(results().goaway).toMatchObject({ code: constants.NGHTTP2_NO_ERROR });
		expect(results().afterClose).toBe("ERR_HTTP2_INVALID_SESSION");
	});
});

describe.each([0, 1])("node:http2 server against Node (run %i)", (index) => {
	const results = () => serverRuns[index]!;

	it("serves the stream API with request trailers and response trailers", () => {
		expect(results().echo).toEqual({
			setCookie: ["a=1", "b=2"],
			server: {
				method: "POST",
				path: "/echo",
				scheme: "http",
				authority: expect.stringMatching(/^127\.0\.0\.1:\d+$/) as unknown,
				custom: "c",
				sensitive: ["authorization"],
				length: 3_000_000,
				hash: results().uploadHash,
				trailers: { "x-client-trailer": "sent" },
			},
			trailers: { "x-server-trailer": "done" },
		});
	});

	it("streams large responses under flow control", () => {
		expect(results().big).toBe(3_000_000);
	});

	it("pushes streams to a client that allows them", () => {
		expect(results().push).toEqual({
			page: "page",
			pushed: { path: "/pushed.css", body: "body{}" },
		});
	});

	it("responds with files and reports missing ones", () => {
		expect(results().file).toEqual({
			status: 200,
			length: String("served from disk\n".length),
			size: String("served from disk\n".length),
			type: "text/plain",
			body: "served from disk\n",
		});
		expect(results().missing).toEqual({ status: 404, body: "ENOENT" });
	});

	it("ends bodiless responses with their head", () => {
		expect(results().head).toEqual({ status: 200, length: "5", body: 0 });
		expect(results().empty).toEqual({ status: 204, body: 0 });
	});

	it("resets a stream with the code the handler chose", () => {
		expect(results().reset).toEqual({
			code: "ERR_HTTP2_STREAM_ERROR",
			rstCode: constants.NGHTTP2_ENHANCE_YOUR_CALM,
		});
	});

	it("serves the compatibility API over TLS", () => {
		expect(results().compat).toEqual({
			status: 201,
			setCookie: ["a=1", "b=2"],
			echo: "compat",
			trailers: { "x-trailer": "t" },
			body: {
				method: "POST",
				url: "/compat",
				httpVersion: "2.0",
				authority: expect.stringMatching(/^localhost:\d+$/) as unknown,
				scheme: "https",
				body: "compat body",
			},
		});
		expect(results().compatPush).toEqual({
			page: "page",
			pushed: { path: "/app.js", type: "text/javascript", body: "js" },
		});
	});

	it("answers 100-continue before reading the body", () => {
		expect(results().continue).toBe("received after continue");
	});

	it("falls back to HTTP/1.1 for TLS clients without h2", () => {
		const { body, ...response } = results().http1 as { body: string };
		expect(response).toEqual({
			status: 201,
			version: "1.1",
			setCookie: ["a=1", "b=2"],
			echo: "h1",
			trailers: { "x-trailer": "t" },
			reused: false,
		});
		expect(JSON.parse(body)).toEqual({
			method: "POST",
			url: "/compat",
			httpVersion: "1.1",
			body: "chunked upload",
		});
		expect(results().http1Continue).toMatchObject({
			status: 200,
			reused: true,
			body: "received after continue",
		});
	});

	it("rejects an invalid unknown protocol timeout", () => {
		expect(results().invalidTimeout).toBe("ERR_OUT_OF_RANGE");
	});

	it("sends a 403 and ends an unhandled TLS connection without ALPN", () => {
		expect(results().rejectUnknown).toMatch(/^HTTP\/1\.0 403 Forbidden\r\n/);
	});

	it("leaves an unknown protocol listener in charge of the connection", () => {
		expect(results().handleUnknown).toBe("listener handled connection");
	});

	it("exits once its servers close", () => {
		expect(results().exit).toEqual({ code: 0, output: ["closed"] });
	});
});
