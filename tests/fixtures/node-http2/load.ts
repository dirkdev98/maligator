/* oxlint-disable no-console -- The fixture reports observable HTTP/2 behavior on standard output. */
// HTTP/2 under load and through connection lifecycle events, against the Node.js
// servers in tests/native/http2-load.test.ts. Every mode prints one JSON line.
//   fetch <base> <limited>      fetch: large bodies, cancellation, GOAWAY, closes, limits
//   late-lookup <limited>       fetch: a request whose lookup ends last keeps its place
//   versions <base> <ca>        the protocol fetch and node:http2 negotiate
//   client <base> <limited> <ca> [cert key]   node:http2 connect: the same, plus mTLS
//   server <key> <cert>         a node:http2 server: prints its port, serves until /shutdown
import { createHash } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http2 from "node:http2";
import type {
	ClientHttp2Session,
	ClientHttp2Stream,
	IncomingHttpHeaders,
	OutgoingHttpHeaders,
	ServerHttp2Stream,
} from "node:http2";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const MB = 1 << 20;
const SIZE = 32 * MB;
// Bodies repeat this block, so both sides can hash a body without holding it.
const block = new Uint8Array(65536);
for (let i = 0; i < block.length; i++) block[i] = (i * 131 + (i >>> 8) * 7) & 255;

const digest = (hash: ReturnType<typeof createHash>) => hash.digest("hex").slice(0, 16);

function payload(size: number): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(size);
	for (let offset = 0; offset < size; offset += block.length)
		out.set(block.subarray(0, Math.min(block.length, size - offset)), offset);
	return out;
}

function blockStream(size: number): ReadableStream<Uint8Array> {
	let sent = 0;
	return new ReadableStream({
		pull(controller) {
			if (sent >= size) {
				controller.close();
				return;
			}
			const length = Math.min(block.length, size - sent);
			controller.enqueue(block.slice(0, length));
			sent += length;
		},
	});
}

const settle = <T>(promise: Promise<T>) =>
	promise.then(
		(value) => value,
		(error: Error & { cause?: Error }) => ({
			error: error.name,
			message: error.message,
			cause: error.cause?.message,
		}),
	);

interface Drained {
	length: number;
	hash: string;
}

/** Reads a fetch body chunk by chunk, optionally pausing every `every` bytes. */
async function drain(response: Response, every = 0, pause = 0): Promise<Drained> {
	const hash = createHash("sha256");
	const reader = response.body!.getReader();
	let length = 0;
	let next = every;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		hash.update(value);
		length += value.length;
		if (every > 0 && length >= next) {
			next += every;
			await sleep(pause);
		}
	}
	return { length, hash: digest(hash) };
}

async function waitForUpload(describe: (path: string) => Promise<unknown>, id: string) {
	for (let i = 0; i < 200; i++) {
		const progress = (await describe(`/progress?id=${id}`)) as { received?: number };
		if ((progress.received ?? 0) >= MB / 2) return;
		await sleep(10);
	}
	throw new Error(`server did not receive half a MiB for ${id} before cancellation`);
}

async function viaFetch(base: string, limited: string) {
	const results: Record<string, unknown> = {};
	const describe = async (path: string) =>
		(await (await fetch(base + path)).json()) as { session: number };
	results.first = await describe("/describe?first");

	results.parallel = await Promise.all([
		fetch(`${base}/sink?id=bytes`, { method: "POST", body: payload(SIZE) }).then(
			(response) => response.json(),
		),
		fetch(`${base}/sink?id=blob`, {
			method: "PUT",
			body: new Blob([payload(SIZE)]),
		}).then((response) => response.json()),
		fetch(`${base}/sink?id=stream`, {
			method: "POST",
			body: blockStream(SIZE),
			duplex: "half",
		} as RequestInit).then((response) => response.json()),
		fetch(`${base}/source?size=${SIZE}&id=parallel`).then((response) => drain(response)),
	]);

	// The stalled stream holds its window; a sibling request still gets through.
	let response = await fetch(`${base}/source?size=${SIZE}&id=slow`);
	await sleep(500);
	const stalled = await describe("/progress?id=slow");
	results.slow = { stalled, ...(await drain(response, 4 * MB, 20)) };

	const down = new AbortController();
	response = await fetch(`${base}/source?size=${SIZE}&id=cancel-down`, {
		signal: down.signal,
	});
	const reader = response.body!.getReader();
	for (let read = 0; read < MB;) read += (await reader.read()).value!.length;
	const sibling = await fetch(`${base}/source?size=${4 * MB}&id=sibling-down`);
	down.abort();
	results.cancelDown = await reader.read().then(
		() => "resolved",
		(error: Error) => error.name,
	);
	results.siblingDown = await drain(sibling);
	results.cancelDownServer = await describe("/closed?id=cancel-down");

	const up = new AbortController();
	let pushed = 0;
	const stuck = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (pushed >= MB) return new Promise<void>(() => {});
			controller.enqueue(block.slice());
			pushed += block.length;
			return undefined;
		},
	});
	const uploading = fetch(`${base}/sink?id=cancel-up`, {
		method: "POST",
		body: stuck,
		duplex: "half",
		signal: up.signal,
	} as RequestInit);
	const siblingUp = fetch(`${base}/sink?id=sibling-up`, {
		method: "POST",
		body: payload(4 * MB),
	});
	await waitForUpload(describe, "cancel-up");
	up.abort();
	results.cancelUp = await uploading.then(
		() => "resolved",
		(error: Error) => error.name,
	);
	results.siblingUp = await (await siblingUp).json();
	results.cancelUpServer = await describe("/closed?id=cancel-up");
	results.afterCancel = await describe("/describe?after-cancel");

	const streamed = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("streamed"));
			controller.close();
		},
	});
	results.goaway = await Promise.all([
		settle(fetch(`${base}/hold?n=0`).then((r) => r.json())),
		settle(fetch(`${base}/hold?n=1`).then((r) => r.json())),
		settle(fetch(`${base}/hold?n=2`).then((r) => r.json())),
		settle(
			fetch(`${base}/hold?n=3`, { method: "POST", body: "buffered" }).then((r) =>
				r.json(),
			),
		),
		settle(
			fetch(`${base}/hold?n=4`, {
				method: "POST",
				body: streamed,
				duplex: "half",
			} as RequestInit).then((r) => r.json()),
		),
	]);
	results.afterGoaway = await describe("/describe?after-goaway");

	const closes: Record<string, unknown> = {};
	for (const mode of ["socket", "close"]) {
		closes[`${mode}Before`] = (await describe(`/close?mode=${mode}`)).session;
		await sleep(300);
		closes[`${mode}After`] = await settle(describe(`/describe?after-${mode}`));
	}
	results.closes = closes;

	results.drop = await settle(
		fetch(`${base}/drop`, { method: "POST", body: payload(SIZE) }).then((r) => r.text()),
	);
	results.afterDrop = await describe("/describe?after-drop");

	const idleBefore = await describe("/describe?idle-before");
	await sleep(6000);
	results.idle = {
		before: idleBefore.session,
		after: (await describe("/describe?idle-after")).session,
	};

	results.limited = await Promise.all(
		Array.from({ length: 20 }, (_, n) =>
			settle(fetch(`${limited}/order?n=${n}`).then((r) => r.json())),
		),
	);
	console.log(JSON.stringify(results));
}

/** The second request's lookup ends after the others reached the server's stream limit. */
async function lateLookup(limited: string) {
	const lookup = dns.lookup as (...args: Array<unknown>) => void;
	let calls = 0;
	(dns as { lookup: unknown }).lookup = (...args: Array<unknown>) => {
		setTimeout(() => lookup(...args), calls++ === 1 ? 300 : 0);
	};
	const results = await Promise.all(
		Array.from({ length: 8 }, (_, n) =>
			settle(fetch(`${limited}/order?n=${n}`).then((r) => r.json())),
		),
	);
	console.log(JSON.stringify({ lookups: calls, results }));
}

async function versions(base: string, caFile: string) {
	const response = await fetch(`${base}/describe?version`);
	const fetched = (await response.json()) as { version: string };
	const session = http2.connect(base, { ca: readFileSync(caFile) });
	await once(session, "connect");
	const alpn = session.alpnProtocol;
	session.close();
	console.log(JSON.stringify({ fetch: fetched.version, http2: alpn }));
}

interface NodeExchange {
	status: number | undefined;
	length: number;
	hash: string;
	text: string;
}

/** One request; the body is hashed as it arrives and kept only when short. */
function request(
	session: ClientHttp2Session,
	headers: OutgoingHttpHeaders,
	body?: Uint8Array | string,
	prepare?: (stream: ClientHttp2Stream) => void,
): Promise<NodeExchange> {
	const stream = session.request(headers, { endStream: body === undefined });
	prepare?.(stream);
	const hash = createHash("sha256");
	let length = 0;
	let text = "";
	let status: number | undefined;
	stream.on(
		"response",
		(head: IncomingHttpHeaders) => (status = Number(head[":status"])),
	);
	stream.on("data", (chunk: Buffer) => {
		hash.update(chunk);
		length += chunk.length;
		if (text.length < 4096) text += chunk.toString();
	});
	if (body !== undefined) stream.end(body);
	return new Promise((resolve, reject) => {
		stream.on("end", () => resolve({ status, length, hash: digest(hash), text }));
		stream.on("error", reject);
	});
}

const json = async (pending: Promise<NodeExchange>) =>
	JSON.parse((await pending).text) as unknown;

async function client(
	base: string,
	limited: string,
	caFile: string,
	cert?: string,
	key?: string,
) {
	const results: Record<string, unknown> = {};
	const ca = readFileSync(caFile);
	if (cert !== undefined && key !== undefined) {
		const session = http2.connect(base, {
			ca,
			cert: readFileSync(cert),
			key: readFileSync(key),
		});
		results.identity = await json(request(session, { ":path": "/whoami" }));
		session.close();
		console.log(JSON.stringify(results));
		return;
	}
	const session = http2.connect(base, { ca });
	await once(session, "connect");
	const describe = (path: string) =>
		json(request(session, { ":path": path })) as Promise<{ session: number }>;
	results.first = await describe("/describe?first");

	const [upload, download] = await Promise.all([
		json(
			request(
				session,
				{ ":method": "POST", ":path": "/sink?id=node-upload" },
				payload(SIZE),
			),
		),
		request(session, { ":path": `/source?size=${SIZE}&id=node-parallel` }),
	]);
	results.parallel = {
		upload,
		download: { length: download.length, hash: download.hash },
	};

	// A paused stream withholds its credit; the session keeps serving others.
	const slow = session.request({ ":path": `/source?size=${SIZE}&id=node-slow` });
	slow.pause();
	await once(slow, "response");
	await sleep(500);
	const stalled = await describe("/progress?id=node-slow");
	const slowHash = createHash("sha256");
	let slowLength = 0;
	for await (const chunk of slow as AsyncIterable<Buffer>) {
		slowHash.update(chunk);
		const before = slowLength;
		slowLength += chunk.length;
		if (Math.floor(before / (4 * MB)) !== Math.floor(slowLength / (4 * MB)))
			await sleep(20);
	}
	results.slow = { stalled, length: slowLength, hash: digest(slowHash) };

	const cancelled = session.request({
		":path": `/source?size=${SIZE}&id=node-cancel-down`,
	});
	let received = 0;
	cancelled.on("data", (chunk: Buffer) => (received += chunk.length));
	while (received < MB) await once(cancelled, "data");
	const sibling = request(session, {
		":path": `/source?size=${4 * MB}&id=node-sibling-down`,
	});
	cancelled.close(http2.constants.NGHTTP2_CANCEL);
	await once(cancelled, "close");
	const siblingDown = await sibling;
	results.cancelDown = {
		rstCode: cancelled.rstCode,
		sibling: { length: siblingDown.length, hash: siblingDown.hash },
		server: await describe("/closed?id=node-cancel-down"),
	};

	const controller = new AbortController();
	const aborted = session.request(
		{ ":method": "POST", ":path": "/sink?id=node-cancel-up" },
		{ signal: controller.signal },
	);
	aborted.write(payload(MB));
	const abortError = once(aborted, "error").then((args) => (args[0] as Error).name);
	await waitForUpload(describe, "node-cancel-up");
	controller.abort();
	results.cancelUp = {
		error: await abortError,
		server: await describe("/closed?id=node-cancel-up"),
	};
	results.afterCancel = await describe("/describe?after-cancel");
	session.close();

	const queued = http2.connect(limited, { ca });
	results.limited = await Promise.all(
		Array.from({ length: 20 }, (_, n) =>
			settle(json(request(queued, { ":path": `/order?n=${n}` }))),
		),
	);
	queued.close();
	console.log(JSON.stringify(results));
}

async function server(keyFile: string, certFile: string) {
	const progress = new Map<string, number>();
	const target = http2.createSecureServer({
		key: readFileSync(keyFile),
		cert: readFileSync(certFile),
	});
	target.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
		const url = new URL(headers[":path"] ?? "/", "https://localhost");
		const id = url.searchParams.get("id") ?? "";
		stream.on("error", () => {});
		switch (url.pathname) {
			case "/sink": {
				const hash = createHash("sha256");
				let length = 0;
				stream.on("data", (chunk: Buffer) => {
					hash.update(chunk);
					length += chunk.length;
				});
				stream.on("end", () => {
					stream.respond({ "content-type": "application/json" });
					stream.end(JSON.stringify({ length, hash: digest(hash) }));
				});
				return;
			}
			case "/source": {
				const size = Number(url.searchParams.get("size"));
				let sent = 0;
				progress.set(id, 0);
				stream.respond();
				const pump = () => {
					while (sent < size) {
						const chunk = block.subarray(0, Math.min(block.length, size - sent));
						sent += chunk.length;
						const accepted = stream.write(chunk, () =>
							progress.set(id, (progress.get(id) ?? 0) + chunk.length),
						);
						if (!accepted) {
							stream.once("drain", pump);
							return;
						}
					}
					stream.end();
				};
				pump();
				return;
			}
			case "/progress":
				stream.respond();
				stream.end(JSON.stringify({ sent: progress.get(id) ?? 0 }));
				return;
			case "/shutdown":
				stream.respond();
				stream.end("bye", () => target.close());
				return;
			default:
				stream.respond({ ":status": 404 });
				stream.end();
		}
	});
	target.listen(0, "127.0.0.1");
	await once(target, "listening");
	console.log(JSON.stringify({ port: (target.address() as AddressInfo).port }));
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "fetch") await viaFetch(args[0]!, args[1]!);
else if (mode === "late-lookup") await lateLookup(args[0]!);
else if (mode === "versions") await versions(args[0]!, args[1]!);
else if (mode === "client") await client(args[0]!, args[1]!, args[2]!, args[3], args[4]);
else if (mode === "server") await server(args[0]!, args[1]!);
else throw new Error(`unknown mode ${String(mode)}`);
