/* oxlint-disable no-console -- The fixture reports observable HTTP/2 behavior on standard output. */
// Drives node:http2 against a Node.js peer. `client <base> <ca>` runs requests
// against the test's server and prints what it observed; `server <key> <cert>
// <file>` prints its ports, serves until /shutdown, then exits.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http2 from "node:http2";
import type {
	ClientHttp2Session,
	ClientHttp2Stream,
	ClientSessionRequestOptions,
	Http2SecureServer,
	Http2Server,
	Http2ServerRequest,
	Http2ServerResponse,
	IncomingHttpHeaders,
	IncomingHttpStatusHeader,
	OutgoingHttpHeaders,
	ServerHttp2Stream,
} from "node:http2";
import type { AddressInfo } from "node:net";

type Fields = Record<string, unknown>;

const digest = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const fieldsOf = (headers: IncomingHttpHeaders): Fields =>
	Object.fromEntries(Object.entries(headers));

function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
	const chunks: Array<Buffer> = [];
	stream.on("data", (chunk: Buffer) => chunks.push(chunk));
	return new Promise((resolve, reject) => {
		stream.on("end", () => resolve(Buffer.concat(chunks)));
		stream.on("error", reject);
	});
}

interface ExchangeOptions {
	body?: string | Buffer;
	options?: ClientSessionRequestOptions;
	prepare?: (stream: ClientHttp2Stream) => void;
}

async function exchange(
	session: ClientHttp2Session,
	headers: OutgoingHttpHeaders,
	{ body, options, prepare }: ExchangeOptions = {},
) {
	const stream = session.request(headers, options);
	prepare?.(stream);
	const infos: Array<number | undefined> = [];
	let trailers: Fields | undefined;
	stream.on("headers", (head: IncomingHttpStatusHeader) => infos.push(head[":status"]));
	stream.on("trailers", (fields: IncomingHttpHeaders) => (trailers = fieldsOf(fields)));
	const response = new Promise<IncomingHttpHeaders & IncomingHttpStatusHeader>(
		(resolve) => {
			stream.on("response", resolve);
		},
	);
	if (body !== undefined) stream.end(body);
	const [head, data] = await Promise.all([response, collect(stream)]);
	return { infos, status: head[":status"], head: fieldsOf(head), body: data, trailers };
}

const json = async (pending: Promise<{ body: Buffer }>) =>
	JSON.parse((await pending).body.toString()) as unknown;

async function client(base: string, caFile: string) {
	const results: Record<string, unknown> = {};
	const session = http2.connect(base, { ca: readFileSync(caFile) });
	const pushes: Array<Promise<Fields>> = [];
	session.on("stream", (pushed: ClientHttp2Stream, headers: IncomingHttpHeaders) => {
		const entry: Fields = { path: headers[":path"], marker: undefined };
		pushed.on("push", (head: IncomingHttpHeaders) => (entry.marker = head["x-pushed"]));
		pushes.push(collect(pushed).then((body) => ({ ...entry, body: body.toString() })));
	});
	await once(session, "connect");
	results.connection = {
		alpn: session.alpnProtocol,
		encrypted: session.encrypted,
		type: session.type,
	};

	const first = await exchange(session, {
		":path": "/describe?first",
		"x-custom": "c",
		authorization: "Bearer secret",
	});
	results.first = {
		status: first.status,
		setCookie: first.head["set-cookie"],
		multi: first.head["x-multi"],
		server: JSON.parse(first.body.toString()) as unknown,
	};
	results.parallel = await Promise.all(
		Array.from({ length: 20 }, (_, i) =>
			json(exchange(session, { ":path": `/describe?n=${i}` })),
		),
	);
	results.upload = await json(
		exchange(
			session,
			{ ":method": "POST", ":path": "/describe" },
			{ body: Buffer.alloc(300_000, "u") },
		),
	);
	results.clientTrailers = await json(
		exchange(
			session,
			{ ":method": "POST", ":path": "/describe" },
			{
				options: { waitForTrailers: true },
				prepare: (stream) => {
					stream.on("wantTrailers", () =>
						stream.sendTrailers({ "x-client-trailer": "sent" }),
					);
					stream.end("trailing");
				},
			},
		),
	);
	results.big = (await exchange(session, { ":path": "/big" })).body.length;
	const trailers = await exchange(session, { ":path": "/trailers" });
	results.trailers = { body: trailers.body.toString(), trailers: trailers.trailers };
	const hints = await exchange(session, { ":path": "/early-hints" });
	results.earlyHints = { infos: hints.infos, status: hints.status };
	const page = await exchange(session, { ":path": "/push" });
	results.push = { page: page.body.toString(), pushes: await Promise.all(pushes) };

	const reset = session.request({ ":path": "/reset" });
	reset.resume();
	results.reset = await new Promise((resolve) => {
		reset.on("error", (error: NodeJS.ErrnoException) =>
			resolve({ code: error.code, message: error.message, rstCode: reset.rstCode }),
		);
	});
	const controller = new AbortController();
	const slow = session.request({ ":path": "/slow" }, { signal: controller.signal });
	slow.on("response", () => controller.abort());
	slow.resume();
	results.abort = await new Promise((resolve) => {
		slow.on("error", (error: Error) =>
			resolve({ name: error.name, rstCode: slow.rstCode }),
		);
	});

	results.ping = await new Promise((resolve) => {
		session.ping(Buffer.from("12345678"), (error, duration, payload) =>
			resolve({ error, duration: typeof duration, payload: payload.toString() }),
		);
	});
	results.settings = await new Promise((resolve) => {
		session.settings({ initialWindowSize: 100_000 }, (error, settings) =>
			resolve({ error, initialWindowSize: settings.initialWindowSize }),
		);
	});
	results.observed = await json(exchange(session, { ":path": "/observed" }));

	const goaway = new Promise((resolve) => {
		session.once("goaway", (code: number, lastStreamID: number) =>
			resolve({ code, lastStreamID }),
		);
	});
	const closed = once(session, "close");
	await exchange(session, { ":path": "/goaway" });
	results.goaway = await goaway;
	await closed;
	try {
		session.request({ ":path": "/" });
		results.afterClose = "accepted";
	} catch (error) {
		results.afterClose = (error as NodeJS.ErrnoException).code;
	}
	console.log(JSON.stringify(results));
}

let served = "";
let servers: Array<Http2Server | Http2SecureServer> = [];

function onStream(stream: ServerHttp2Stream, headers: IncomingHttpHeaders) {
	stream.on("error", () => {});
	switch (headers[":path"]) {
		case "/echo": {
			let trailers: Fields | undefined;
			stream.on(
				"trailers",
				(fields: IncomingHttpHeaders) => (trailers = fieldsOf(fields)),
			);
			void collect(stream).then((body) => {
				stream.respond(
					{ "content-type": "application/json", "set-cookie": ["a=1", "b=2"] },
					{ waitForTrailers: true },
				);
				stream.on("wantTrailers", () =>
					stream.sendTrailers({ "x-server-trailer": "done" }),
				);
				stream.end(
					JSON.stringify({
						method: headers[":method"],
						path: headers[":path"],
						scheme: headers[":scheme"],
						authority: headers[":authority"],
						custom: headers["x-custom"],
						sensitive: (headers as Record<symbol, unknown>)[http2.sensitiveHeaders],
						length: body.length,
						hash: digest(body),
						trailers,
					}),
				);
			});
			return;
		}
		case "/big":
			stream.respond();
			stream.end(Buffer.alloc(3_000_000, "b"));
			return;
		case "/push":
			stream.pushStream({ ":path": "/pushed.css" }, (error, pushed) => {
				pushed.respond({ "content-type": "text/css" });
				pushed.end("body{}");
			});
			stream.respond();
			stream.end("page");
			return;
		case "/file":
			stream.respondWithFile(
				served,
				{ "content-type": "text/plain" },
				{ statCheck: (stats, fields) => void (fields["x-size"] = String(stats.size)) },
			);
			return;
		case "/missing-file":
			stream.respondWithFile(`${served}.missing`, undefined, {
				onError: (error: NodeJS.ErrnoException) => {
					stream.respond({ ":status": 404 });
					stream.end(error.code);
				},
			});
			return;
		case "/head":
			stream.respond({ "content-length": 5 });
			return;
		case "/empty":
			stream.respond({ ":status": 204 });
			return;
		case "/reset":
			stream.close(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
			return;
		case "/shutdown":
			stream.respond();
			stream.end("bye");
			for (const listening of servers) listening.close();
			return;
		default:
			stream.respond({ ":status": 404 });
			stream.end();
	}
}

function onRequest(request: Http2ServerRequest, response: Http2ServerResponse) {
	switch (request.url) {
		case "/compat": {
			const chunks: Array<Buffer> = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				response.setHeader("set-cookie", ["a=1", "b=2"]);
				response.setHeader("x-echo", request.headers["x-custom"] ?? "");
				response.addTrailers({ "x-trailer": "t" });
				response.writeHead(201, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						method: request.method,
						url: request.url,
						httpVersion: request.httpVersion,
						authority: request.authority,
						scheme: request.scheme,
						body: Buffer.concat(chunks).toString(),
					}),
				);
			});
			return;
		}
		case "/compat-push":
			response.createPushResponse({ ":path": "/app.js" }, (error, pushed) => {
				pushed.setHeader("content-type", "text/javascript");
				pushed.end("js");
			});
			response.end("page");
			return;
		case "/continue": {
			const chunks: Array<Buffer> = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () =>
				response.end(`received ${Buffer.concat(chunks).toString()}`),
			);
			return;
		}
		default:
			response.writeHead(404).end();
	}
}

async function server(keyFile: string, certFile: string, servedFile: string) {
	served = servedFile;
	const plain = http2.createServer();
	plain.on("stream", onStream);
	const credentials = { key: readFileSync(keyFile), cert: readFileSync(certFile) };
	const secure = http2.createSecureServer(
		{ ...credentials, allowHTTP1: true },
		onRequest,
	);
	let invalidTimeout: string | undefined;
	try {
		http2.createSecureServer({ ...credentials, unknownProtocolTimeout: -1 });
	} catch (error) {
		invalidTimeout = (error as NodeJS.ErrnoException).code;
	}
	const rejectUnknown = http2.createSecureServer({
		...credentials,
		unknownProtocolTimeout: 250,
	});
	const handleUnknown = http2.createSecureServer({
		...credentials,
		unknownProtocolTimeout: 1,
	});
	handleUnknown.on("unknownProtocol", (socket) => {
		setTimeout(() => socket.end("listener handled connection"), 25);
	});
	servers = [plain, secure, rejectUnknown, handleUnknown];
	for (const listening of servers) {
		listening.listen(0, "127.0.0.1");
		await once(listening, "listening");
	}
	const port = (listening: Http2Server | Http2SecureServer) =>
		(listening.address() as AddressInfo).port;
	console.log(
		JSON.stringify({
			plain: port(plain),
			secure: port(secure),
			rejectUnknown: port(rejectUnknown),
			handleUnknown: port(handleUnknown),
			invalidTimeout,
		}),
	);
	await Promise.all(servers.map((listening) => once(listening, "close")));
	console.log("closed");
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "client") await client(args[0]!, args[1]!);
else await server(args[0]!, args[1]!, args[2]!);
