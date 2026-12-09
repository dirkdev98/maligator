import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, constants, createSecureServer } from "node:http2";
import type {
	Http2ServerRequest,
	Http2ServerResponse,
	Http2Session,
	ServerHttp2Stream,
} from "node:http2";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-http2-load-"));
const exec = promisify(execFile);
const tls = (name: string) => path.resolve("tests/fixtures/tls", name);
const credentials = {
	cert: readFileSync(tls("localhost-server-cert.pem")),
	key: readFileSync(tls("localhost-server-key.pem")),
};
const ca = readFileSync(tls("localhost-cert.pem"));

const MB = 1 << 20;
const SIZE = 32 * MB;
// The fixture's body pattern: this block, repeated and cut to length.
const block = Buffer.alloc(65536);
for (let i = 0; i < block.length; i++) block[i] = (i * 131 + (i >>> 8) * 7) & 255;
const shortHash = (hash: ReturnType<typeof createHash>) =>
	hash.digest("hex").slice(0, 16);
function patternHash(size: number) {
	const hash = createHash("sha256");
	for (let offset = 0; offset < size; offset += block.length)
		hash.update(block.subarray(0, Math.min(block.length, size - offset)));
	return shortHash(hash);
}
const pattern = (size: number) => ({ length: size, hash: patternHash(size) });

const sessions = new WeakMap<Http2Session, number>();
let sessionCount = 0;
const sessionOf = (session: Http2Session | undefined) => {
	if (session === undefined) return null;
	if (!sessions.has(session)) sessions.set(session, ++sessionCount);
	return sessions.get(session)!;
};

interface Closed {
	rstCode: number;
	aborted: boolean;
}

// Per-run server state, keyed by the fixture's request ids.
let sent: Map<string, number>;
let received: Map<string, number>;
let closed: Map<string, Closed>;
let held: Array<{ stream: ServerHttp2Stream; response: Http2ServerResponse; n: string }>;
let goawaySent: boolean;
let arrivals: number;
function resetState() {
	sent = new Map();
	received = new Map();
	closed = new Map();
	held = [];
	goawaySent = false;
	arrivals = 0;
}
resetState();

const json = (response: Http2ServerResponse, value: unknown) =>
	response
		.writeHead(200, { "content-type": "application/json" })
		.end(JSON.stringify(value));

function hold(request: Http2ServerRequest, response: Http2ServerResponse, n: string) {
	const stream = request.stream;
	const session = stream.session!;
	request.resume();
	if (goawaySent) {
		json(response, { n, session: sessionOf(session) });
		return;
	}
	held.push({ stream, response, n });
	if (held.length < 5) return;
	// The first two streams were processed; the client must retry the rest.
	goawaySent = true;
	const last = held[1]!.stream.id!;
	session.goaway(constants.NGHTTP2_NO_ERROR, last);
	for (const entry of held)
		if (entry.stream.id! <= last)
			json(entry.response, { n: entry.n, session: sessionOf(session) });
}

function serve(request: Http2ServerRequest, response: Http2ServerResponse) {
	const url = new URL(request.url, "https://localhost");
	const id = url.searchParams.get("id") ?? "";
	const stream = request.httpVersion === "2.0" ? request.stream : undefined;
	const session = stream?.session;
	const recordClose = () =>
		stream?.on("close", () =>
			closed.set(id, { rstCode: stream.rstCode, aborted: stream.aborted }),
		);
	switch (url.pathname) {
		case "/sink": {
			recordClose();
			const hash = createHash("sha256");
			let length = 0;
			request.on("data", (chunk: Buffer) => {
				hash.update(chunk);
				length += chunk.length;
				received.set(id, length);
			});
			request.on("end", () => json(response, { length, hash: shortHash(hash) }));
			return;
		}
		case "/source": {
			recordClose();
			const size = Number(url.searchParams.get("size"));
			let queued = 0;
			sent.set(id, 0);
			response.writeHead(200);
			const pump = () => {
				while (queued < size && !response.destroyed) {
					const chunk = block.subarray(0, Math.min(block.length, size - queued));
					queued += chunk.length;
					const more = response.write(chunk, () =>
						sent.set(id, sent.get(id)! + chunk.length),
					);
					if (!more) {
						response.once("drain", pump);
						return;
					}
				}
				if (!response.destroyed) response.end();
			};
			pump();
			return;
		}
		case "/progress":
			json(response, {
				session: sessionOf(session),
				sent: sent.get(id),
				received: received.get(id),
			});
			return;
		case "/closed": {
			const started = Date.now();
			const poll = () => {
				const result = closed.get(id);
				if (result !== undefined || Date.now() - started > 5000)
					json(response, result ?? null);
				else setTimeout(poll, 10);
			};
			poll();
			return;
		}
		case "/hold":
			hold(request, response, url.searchParams.get("n")!);
			return;
		case "/close": {
			const mode = url.searchParams.get("mode");
			json(response, { session: sessionOf(session) });
			// A bare socket close carries no GOAWAY; close() sends one and waits for streams.
			setTimeout(
				() => (mode === "socket" ? session?.socket.destroy() : session?.close()),
				50,
			);
			return;
		}
		case "/drop":
			request.once("data", () => session?.socket.destroy());
			return;
		default:
			request.resume();
			request.on("end", () =>
				json(response, {
					version: request.httpVersion,
					session: sessionOf(session),
					path: request.url,
				}),
			);
	}
}

const server = createSecureServer({ ...credentials, allowHTTP1: true }, serve);
const limited = createSecureServer(
	{ ...credentials, settings: { maxConcurrentStreams: 1 } },
	(request, response) => {
		const arrival = arrivals++;
		request.resume();
		// Holding each stream open briefly keeps the later requests queued at the limit.
		setTimeout(() => {
			json(response, {
				n: Number(new URL(request.url, "https://localhost").searchParams.get("n")),
				arrival,
				session: sessionOf(request.stream.session),
			});
		}, 10);
	},
);
const mutual = createSecureServer(
	{ ...credentials, ca: readFileSync(tls("client-ca-cert.pem")), requestCert: true },
	(request, response) => {
		const socket = request.stream.session!.socket as TLSSocket;
		json(response, {
			authorized: socket.authorized,
			subject: socket.getPeerCertificate().subject.CN,
		});
	},
);

const listen = async (target: typeof server) => {
	target.listen(0, "127.0.0.1");
	await once(target, "listening");
	return `https://localhost:${(target.address() as AddressInfo).port}`;
};

interface Variant {
	binary: string;
	env: NodeJS.ProcessEnv;
}

// What the fixture reports, per mode.
interface Body {
	length: number;
	hash: string;
}
interface Described {
	session: number;
}
interface Failure {
	error: string;
	message: string;
	cause?: string;
}
interface Stalled extends Body {
	stalled: { session: number; sent: number };
}
interface Arrival {
	n: number;
	arrival: number;
	session: number;
}
interface Held extends Described {
	n: string;
}
interface FetchResults {
	first: Described;
	parallel: Array<Body>;
	slow: Stalled;
	cancelDown: string;
	siblingDown: Body;
	cancelDownServer: Closed;
	cancelUp: string;
	siblingUp: Body;
	cancelUpServer: Closed;
	afterCancel: Described;
	goaway: [Held, Held, Held, Held, Failure];
	afterGoaway: Described;
	closes: {
		socketBefore: number;
		socketAfter: Described;
		closeBefore: number;
		closeAfter: Described;
	};
	drop: Failure;
	afterDrop: Described;
	idle: { before: number; after: number };
	limited: Array<Arrival>;
}
interface ClientResults {
	first: Described;
	parallel: { upload: Body; download: Body };
	slow: Stalled;
	cancelDown: { rstCode: number; sibling: Body; server: Closed };
	cancelUp: { error: string; server: Closed };
	afterCancel: Described;
	limited: Array<Arrival>;
}
interface ServerResults {
	sink: Body;
	source: Body;
	stalled: { sent: number };
	slow: Body;
}

async function run<T>(binary: string, args: Array<string>, env: NodeJS.ProcessEnv = {}) {
	resetState();
	const invocation = resolveHarnessExecutionInvocation(binary);
	const { stdout } = await exec(invocation.executable, [...invocation.args, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env, NODE_EXTRA_CA_CERTS: tls("localhost-cert.pem") },
		maxBuffer: 16 * MB,
		timeout: 240_000,
	});
	return JSON.parse(stdout) as T;
}

/** Drives the fixture's node:http2 server from a Node.js client. */
async function runServer({ binary, env }: Variant): Promise<ServerResults> {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const child = spawn(
		invocation.executable,
		[
			...invocation.args,
			"server",
			tls("localhost-server-key.pem"),
			tls("localhost-server-cert.pem"),
		],
		{ env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] },
	);
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const { port } = JSON.parse((await lines.next()).value as string) as { port: number };
	// Node counts the queued upload against its session memory limit.
	const session = connect(`https://localhost:${port}`, { ca, maxSessionMemory: 256 });
	const call = (requestPath: string, body?: Buffer, pause = false) =>
		new Promise<{ length: number; hash: string; text: string }>((resolve, reject) => {
			const stream = session.request(
				{ ":method": body === undefined ? "GET" : "POST", ":path": requestPath },
				{ endStream: body === undefined },
			);
			const hash = createHash("sha256");
			let length = 0;
			let text = "";
			const consume = () =>
				stream.on("data", (chunk: Buffer) => {
					hash.update(chunk);
					length += chunk.length;
					if (text.length < 4096) text += chunk.toString();
				});
			if (pause) stream.once("response", () => setTimeout(consume, 500));
			else consume();
			stream.on("end", () => resolve({ length, hash: shortHash(hash), text }));
			stream.on("error", reject);
			if (body !== undefined) stream.end(body);
		});
	const upload = Buffer.alloc(SIZE);
	for (let offset = 0; offset < SIZE; offset += block.length) block.copy(upload, offset);
	const [sink, source] = await Promise.all([
		call("/sink?id=upload", upload),
		call(`/source?size=${SIZE}&id=download`),
	]);
	const slow = call(`/source?size=${SIZE}&id=slow`, undefined, true);
	await sleep(300);
	const stalled = JSON.parse((await call("/progress?id=slow")).text) as { sent: number };
	const drained = await slow;
	await call("/shutdown");
	session.close();
	await once(child, "exit");
	return {
		sink: JSON.parse(sink.text) as Body,
		source: { length: source.length, hash: source.hash },
		stalled,
		slow: { length: drained.length, hash: drained.hash },
	};
}

const variants: Array<Variant> = [];
const fetchRuns: Array<FetchResults> = [];
const clientRuns: Array<ClientResults> = [];
const serverRuns: Array<ServerResults> = [];
let lateLookup: { lookups: number; results: Array<Arrival> };
let optOut: { fetch: string; http2: string };
let identity: { identity: { authorized: boolean; subject: string } };

beforeAll(async () => {
	const base = await listen(server);
	const limitedBase = await listen(limited);
	const mutualBase = await listen(mutual);
	const build = (compiled: boolean) =>
		buildNativeBinary({
			fixture: "tests/fixtures/node-http2/load.ts",
			name: compiled ? "http2-load" : "http2-load-interpreted",
			compiled,
			mainFile: HOST_MAIN,
			outDir,
		});
	const compiled = build(true);
	const interpreted = build(false);
	variants.push(
		{ binary: compiled, env: {} },
		// Collecting at every safepoint shows streams keep their exchanges alive.
		{ binary: compiled, env: STRESS_ENV },
		{ binary: interpreted, env: {} },
	);
	for (const variant of variants) {
		const { binary, env } = variant;
		fetchRuns.push(await run<FetchResults>(binary, ["fetch", base, limitedBase], env));
		clientRuns.push(
			await run<ClientResults>(
				binary,
				["client", base, limitedBase, tls("localhost-cert.pem")],
				env,
			),
		);
		serverRuns.push(await runServer(variant));
	}
	lateLookup = await run<typeof lateLookup>(compiled, ["late-lookup", limitedBase]);
	optOut = await run<typeof optOut>(
		compiled,
		["versions", base, tls("localhost-cert.pem")],
		{
			MAL_FETCH_HTTP2: "0",
		},
	);
	identity = await run<typeof identity>(compiled, [
		"client",
		mutualBase,
		limitedBase,
		tls("localhost-cert.pem"),
		tls("client-cert.pem"),
		tls("client-key.pem"),
	]);
}, 900_000);

afterAll(() => {
	for (const target of [server, limited, mutual]) target.close();
	rmSync(outDir, { recursive: true, force: true });
});

// The stalled consumer's stream window plus socket buffers; far below the body.
const STALL_BOUND = 8 * MB;

const RUNS = ["compiled", "compiled under GC stress", "interpreted"].map(
	(label, index) => ({
		label,
		index,
	}),
);

describe.each(RUNS)("fetch over HTTP/2 under load ($label)", ({ index }) => {
	const results = () => fetchRuns[index]!;
	const first = () => results().first.session;

	it("moves 32 MB bodies both ways on concurrent streams", () => {
		const [bytes, blob, streamed, download] = results().parallel;
		expect(bytes).toEqual(pattern(SIZE));
		expect(blob).toEqual(pattern(SIZE));
		expect(streamed).toEqual(pattern(SIZE));
		expect(download).toEqual(pattern(SIZE));
	});

	it("stops reading a stalled response at its window while siblings proceed", () => {
		const slow = results().slow;
		expect(slow.stalled.session).toBe(first());
		expect(slow.stalled.sent).toBeLessThan(STALL_BOUND);
		expect({ length: slow.length, hash: slow.hash }).toEqual(pattern(SIZE));
	});

	it("cancels one stream mid-body while a sibling download completes", () => {
		expect(results().cancelDown).toBe("AbortError");
		expect(results().siblingDown).toEqual(pattern(4 * MB));
		expect(results().cancelDownServer).toMatchObject({
			rstCode: constants.NGHTTP2_CANCEL,
		});
	});

	it("cancels one upload mid-body while a sibling upload completes", () => {
		expect(results().cancelUp).toBe("AbortError");
		expect(results().siblingUp).toEqual(pattern(4 * MB));
		expect(results().cancelUpServer).toMatchObject({ rstCode: constants.NGHTTP2_CANCEL });
		expect(results().afterCancel.session).toBe(first());
	});

	it("finishes streams under a GOAWAY and replays the unprocessed ones elsewhere", () => {
		const [n0, n1, n2, n3, n4] = results().goaway;
		expect(n0.session).toBe(n1.session);
		expect(n2.session).not.toBe(n0.session);
		expect(n3).toEqual({ n: "3", session: n2.session });
		expect(n4).toEqual({
			error: "TypeError",
			message: "fetch failed",
			cause: "HTTP/2 server closed the connection before processing the request",
		});
		expect(results().afterGoaway.session).toBe(n2.session);
	});

	it("reconnects after the server closes an idle pooled connection", () => {
		const { socketBefore, socketAfter, closeBefore, closeAfter } = results().closes;
		// A failed fetch settles as a failure without a session.
		expect(socketAfter.session).toEqual(expect.any(Number));
		expect(socketAfter.session).not.toBe(socketBefore);
		expect(closeAfter.session).toEqual(expect.any(Number));
		expect(closeAfter.session).not.toBe(closeBefore);
	});

	it("fails a request whose connection drops mid-upload and then reconnects", () => {
		expect(results().drop).toMatchObject({ error: "TypeError", message: "fetch failed" });
		expect(results().afterDrop.session).toEqual(expect.any(Number));
	});

	it("keeps an idle connection pooled while the server keeps it open", () => {
		expect(results().idle.after).toBe(results().idle.before);
	});

	it("queues requests at the server's stream limit and runs them in order", () => {
		const limitedResults = results().limited;
		expect(limitedResults.map((entry) => entry.n)).toEqual(
			Array.from({ length: 20 }, (_, n) => n),
		);
		const arrived = limitedResults.map((entry) => entry.arrival);
		expect(arrived).toEqual(arrived.toSorted((a, b) => a - b));
		expect(new Set(limitedResults.map((entry) => entry.session)).size).toBe(1);
	});
});

describe.each(RUNS)("node:http2 client under load ($label)", ({ index }) => {
	const results = () => clientRuns[index]!;
	const first = () => results().first.session;

	it("moves 32 MB both ways on concurrent streams", () => {
		expect(results().parallel).toEqual({
			upload: pattern(SIZE),
			download: pattern(SIZE),
		});
	});

	it("withholds credit from a paused stream while siblings proceed", () => {
		const slow = results().slow;
		expect(slow.stalled.session).toBe(first());
		expect(slow.stalled.sent).toBeLessThan(STALL_BOUND);
		expect({ length: slow.length, hash: slow.hash }).toEqual(pattern(SIZE));
	});

	it("closes one stream mid-body while a sibling completes", () => {
		expect(results().cancelDown).toMatchObject({
			rstCode: constants.NGHTTP2_CANCEL,
			sibling: pattern(4 * MB),
			server: { rstCode: constants.NGHTTP2_CANCEL },
		});
	});

	it("aborts an upload through its signal and keeps the session", () => {
		expect(results().cancelUp).toMatchObject({
			error: "AbortError",
			server: { rstCode: constants.NGHTTP2_CANCEL },
		});
		expect(results().afterCancel.session).toBe(first());
	});

	it("queues requests at the server's stream limit and runs them in order", () => {
		const limitedResults = results().limited;
		expect(limitedResults.map((entry) => entry.n)).toEqual(
			Array.from({ length: 20 }, (_, n) => n),
		);
		const arrived = limitedResults.map((entry) => entry.arrival);
		expect(arrived).toEqual(arrived.toSorted((a, b) => a - b));
	});
});

describe.each(RUNS)("node:http2 server under load ($label)", ({ index }) => {
	const results = () => serverRuns[index]!;

	it("receives and sends 32 MB on concurrent streams", () => {
		expect(results().sink).toEqual(pattern(SIZE));
		expect(results().source).toEqual(pattern(SIZE));
	});

	it("stops sending to a client that withholds its window", () => {
		expect(results().stalled.sent).toBeLessThan(STALL_BOUND);
		expect(results().slow).toEqual(pattern(SIZE));
	});
});

describe("fetch over HTTP/2 with a late lookup", () => {
	it("keeps a request whose lookup ends last in start order at the stream limit", () => {
		const { lookups, results } = lateLookup;
		expect(results.map((entry) => entry.n)).toEqual(
			Array.from({ length: 8 }, (_, n) => n),
		);
		const arrived = results.map((entry) => entry.arrival);
		expect(arrived).toEqual(arrived.toSorted((a, b) => a - b));
		expect(new Set(results.map((entry) => entry.session)).size).toBe(1);
		expect(lookups).toBeGreaterThan(1);
	});
});

describe("HTTP/2 configuration", () => {
	it("keeps fetch on HTTP/1.1 when MAL_FETCH_HTTP2=0, leaving node:http2 alone", () => {
		expect(optOut).toEqual({ fetch: "1.1", http2: "h2" });
	});

	it("presents a client certificate through http2.connect options", () => {
		expect(identity.identity).toEqual({ authorized: true, subject: "maligator-client" });
	});
});
