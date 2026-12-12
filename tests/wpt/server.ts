import { once } from "node:events";
import { createServer, IncomingMessage, maxHeaderSize, ServerResponse } from "node:http";
import type { Server } from "node:http";
import type { Socket } from "node:net";
import type { WptManifestEntry, WptPinnedTest } from "./harness.ts";

const loopback = "127.0.0.1";
const resources = "/fetch/api/resources/";

function trickle(response: ServerResponse, query: URLSearchParams) {
	const delay = Number(query.get("ms") ?? 500);
	let remaining = Number(query.get("count") ?? 50);
	let timer = setTimeout(() => {
		if (!query.has("notype")) response.setHeader("Content-Type", "text/plain");
		response.flushHeaders();
		timer = setTimeout(writeChunk, delay);
	}, delay);
	response.once("close", () => clearTimeout(timer));

	function writeChunk() {
		if (remaining-- === 0) {
			response.end();
			return;
		}
		response.write("TEST_TRICKLE\n");
		timer = setTimeout(writeChunk, delay);
	}
}

function inspectHeaders(
	request: IncomingMessage,
	response: ServerResponse,
	query: URLSearchParams,
) {
	for (const name of query.get("headers")?.split("|") ?? []) {
		const value = request.headers[name.toLowerCase()];
		if (value !== undefined) response.setHeader(`X-Request-${name}`, value);
	}
	response.setHeader("Content-Type", "text/plain");
	response.end();
}

function badChunkEncoding(response: ServerResponse, query: URLSearchParams) {
	const delay = Number(query.get("ms") ?? 1000);
	let remaining = Number(query.get("count") ?? 50);
	let timer = setTimeout(() => {
		response.setHeader("Transfer-Encoding", "chunked");
		response.flushHeaders();
		timer = setTimeout(writeChunk, delay);
	}, delay);
	response.once("close", () => clearTimeout(timer));

	function writeChunk() {
		if (remaining-- === 0) {
			// Write the invalid chunk framing directly so Node cannot encode it as data.
			response.socket?.end("garbage");
			return;
		}
		response.write("TEST_CHUNK");
		timer = setTimeout(writeChunk, delay);
	}
}

function methodResponse(request: IncomingMessage, response: ServerResponse) {
	const chunks: Array<Buffer> = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("error", () => response.destroy());
	request.on("end", () => {
		response.setHeader("X-Request-Method", request.method ?? "");
		for (const name of ["type", "length", "encoding", "language", "location"]) {
			const header = `content-${name}`;
			response.setHeader(`X-Request-${header}`, request.headers[header] ?? "NO");
		}
		response.end(Buffer.concat(chunks));
	});
}

function statusResponse(request: IncomingMessage, response: ServerResponse, url: URL) {
	// wptserve exposes query values as bytes. URLSearchParams decodes them as UTF-8.
	const content = /(?:^\?|&)content=([^&]*)/.exec(url.search)?.[1] ?? "";
	const bytes = Buffer.from(
		content
			.replaceAll("+", " ")
			.replace(/%([\da-f]{2})/gi, (_, hex: string) =>
				String.fromCharCode(Number.parseInt(hex, 16)),
			),
		"latin1",
	);
	response.writeHead(
		Number(url.searchParams.get("code") ?? 200),
		url.searchParams.get("text") ?? "OMG",
		{
			"Content-Type": url.searchParams.get("type") ?? "",
			"X-Request-Method": request.method ?? "",
			"Content-Length": bytes.length,
		},
	);
	response.end(bytes);
}

function redirectResponse(
	response: ServerResponse,
	query: URLSearchParams,
	redirects: Map<string, number>,
) {
	const token = query.get("token");
	const count = token === null ? 1 : (redirects.get(token) ?? 0) + 1;
	if (token !== null) redirects.set(token, count);
	response.setHeader("Content-Type", "text/plain");
	const maximum = query.get("max_count");
	if (maximum !== null && count > Number(maximum)) {
		response.end(String(count - 1));
		return;
	}
	const location = query.get("location");
	if (location !== null) {
		const params = new URLSearchParams(query);
		params.set("count", String(count));
		response.setHeader(
			"Location",
			location + (location.includes("?") ? "&" : "?") + params.toString(),
		);
	}
	response.writeHead(Number(query.get("redirect_status") ?? 302), {
		"Cache-Control": "no-cache",
		Pragma: "no-cache",
	});
	response.end();
}

function acceptExtensionRedirects(server: Server, redirects: Map<string, number>) {
	const requests = new WeakMap<
		Socket,
		{ head: Buffer | null; acceptExtension: boolean; replied: boolean }
	>();
	server.on("connection", (socket: Socket) => {
		const request = {
			head: Buffer.alloc(0) as Buffer | null,
			acceptExtension: false,
			replied: false,
		};
		requests.set(socket, request);
		socket.prependListener("data", (chunk: Buffer) => {
			if (request.head === null || request.head.length > maxHeaderSize) return;
			request.head = Buffer.concat([
				request.head,
				chunk.subarray(0, maxHeaderSize + 1 - request.head.length),
			]);
			if (request.acceptExtension) reply(socket, request.head);
		});
	});
	server.prependListener("request", (request: IncomingMessage) => {
		const pending = requests.get(request.socket);
		if (pending !== undefined) pending.head = null;
		request.once("end", () => {
			if (pending !== undefined) pending.head = Buffer.alloc(0);
		});
	});
	server.on("clientError", (error: NodeJS.ErrnoException, socket: Socket) => {
		const request = requests.get(socket);
		if (request?.replied) return;
		if (
			request === undefined ||
			request.head === null ||
			error.code !== "HPE_INVALID_METHOD"
		) {
			socket.destroy();
			return;
		}
		// node:http rejects extension methods before calling the request handler.
		// wptserve accepts them on redirect.py, which only reads the request target.
		request.acceptExtension = true;
		reply(socket, request.head);
	});

	function reply(socket: Socket, head: Buffer) {
		const end = head.indexOf("\r\n\r\n");
		if (end < 0 && head.length <= maxHeaderSize) return;
		const line = head.toString("ascii", 0, head.indexOf("\r\n"));
		const target = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+ (\/[^ ]*) HTTP\/1\.1$/.exec(line)?.[1];
		if (target === undefined || end < 0 || !socket.writable) {
			socket.destroy();
			return;
		}
		const url = new URL(target, `http://${loopback}`);
		if (url.pathname !== `${resources}redirect.py`) {
			socket.destroy();
			return;
		}
		const pending = requests.get(socket);
		if (pending !== undefined) {
			pending.replied = true;
			pending.head = null;
		}
		const request = new IncomingMessage(socket);
		request.httpVersionMajor = 1;
		request.httpVersionMinor = 1;
		const response = new ServerResponse(request);
		response.shouldKeepAlive = false;
		response.assignSocket(socket);
		response.once("finish", () => socket.end());
		redirectResponse(response, url.searchParams, redirects);
	}
}

export async function withWptServer<T>(
	entry: WptManifestEntry,
	pinned: WptPinnedTest,
	run: (origin: string) => Promise<T>,
): Promise<{ result: T; missingHandlers: Array<string> }> {
	const files = new Map([
		[`/${entry.path}`, Buffer.from(pinned.source)],
		...(pinned.resources ?? []).map(({ path, bytes }) => [`/${path}`, bytes] as const),
	]);
	const missingHandlers = new Set<string>();
	const redirects = new Map<string, number>();
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", `http://${loopback}`);
		const file = files.get(url.pathname);
		if (file !== undefined) {
			const contentType = url.pathname.endsWith(".json")
				? "application/json"
				: "text/plain";
			response.writeHead(200, {
				"Content-Type": contentType,
				"Content-Length": file.length,
			});
			response.end(file);
		} else if (url.pathname === `${resources}trickle.py`) {
			request.resume();
			request.on("end", () => trickle(response, url.searchParams));
		} else if (url.pathname === `${resources}bad-chunk-encoding.py`) {
			badChunkEncoding(response, url.searchParams);
		} else if (url.pathname === `${resources}method.py`) {
			methodResponse(request, response);
		} else if (url.pathname === `${resources}status.py`) {
			statusResponse(request, response, url);
		} else if (url.pathname === `${resources}inspect-headers.py`) {
			inspectHeaders(request, response, url.searchParams);
		} else if (url.pathname === `${resources}redirect.py`) {
			redirectResponse(response, url.searchParams, redirects);
		} else if (url.pathname === `${resources}clean-stash.py`) {
			const token = url.searchParams.get("token");
			response.end(token !== null && redirects.delete(token) ? "1" : "0");
		} else {
			if (url.pathname.endsWith(".py")) missingHandlers.add(url.pathname);
			response.writeHead(404);
			response.end();
		}
	});
	acceptExtensionRedirects(server, redirects);
	const listening = once(server, "listening");
	server.listen(0, loopback);
	await listening;
	try {
		const address = server.address();
		if (address === null || typeof address === "string")
			throw new Error("WPT fixture server has no loopback address");
		const result = await run(`http://${loopback}:${address.port}`);
		return { result, missingHandlers: [...missingHandlers] };
	} finally {
		const closed = new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
		server.closeAllConnections();
		await closed;
	}
}
