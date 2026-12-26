import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	STRESS_ENV,
	waitForPort,
	withServer,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fetch-stream-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

interface RawConnection {
	write(data: string | Buffer): void;
	/** Resolves once `data` has been handed to the kernel. */
	send(data: Buffer): Promise<void>;
	/** Resolves with everything received once `predicate` holds for it. */
	waitFor(predicate: (received: string) => boolean): Promise<string>;
	/** Resolves with everything received once the server closes the connection. */
	closed(): Promise<string>;
}

/**
 * A socket that speaks the wire directly, for assertions about framing and about
 * what arrives before the exchange is complete. Node's fetch hides both.
 */
function openRaw(base: string): Promise<RawConnection> {
	const url = new URL(base);
	return new Promise((resolve, reject) => {
		const socket = connect(Number(url.port), url.hostname);
		let received = "";
		const waiters = new Set<() => void>();
		const closed = new Promise<string>((done) => {
			socket.on("close", () => done(received));
		});
		socket.on("data", (chunk: Buffer) => {
			received += chunk.toString("latin1");
			for (const wake of waiters) wake();
		});
		socket.on("error", () => socket.destroy());
		socket.on("connect", () => {
			resolve({
				write: (data) => socket.write(data),
				send: (data) =>
					new Promise((done) => {
						socket.write(data, () => done());
					}),
				waitFor: (predicate) =>
					new Promise((done, fail) => {
						const timer = setTimeout(() => {
							waiters.delete(check);
							socket.destroy();
							fail(new Error(`timed out; received ${JSON.stringify(received)}`));
						}, 10_000);
						const check = () => {
							if (!predicate(received)) return;
							clearTimeout(timer);
							waiters.delete(check);
							done(received);
						};
						waiters.add(check);
						check();
					}),
				async closed() {
					let timer: NodeJS.Timeout | undefined;
					try {
						return await Promise.race([
							closed,
							new Promise<never>((_, fail) => {
								timer = setTimeout(() => {
									socket.destroy();
									fail(
										new Error(
											`connection stayed open; received ${JSON.stringify(received)}`,
										),
									);
								}, 10_000);
							}),
						]);
					} finally {
						clearTimeout(timer);
					}
				},
			});
		});
		socket.once("error", reject);
	});
}

function splitResponse(response: string): { head: string; body: string } {
	const end = response.indexOf("\r\n\r\n");
	if (end < 0) return { head: response, body: "" };
	return { head: response.slice(0, end), body: response.slice(end + 4) };
}

/** Decodes a chunked body; `terminated` says whether the final empty chunk arrived. */
function decodeChunked(body: string): { data: string; terminated: boolean } {
	let data = "";
	let offset = 0;
	for (;;) {
		const lineEnd = body.indexOf("\r\n", offset);
		if (lineEnd < 0) return { data, terminated: false };
		const size = Number.parseInt(body.slice(offset, lineEnd), 16);
		if (size === 0) return { data, terminated: body.startsWith("\r\n", lineEnd + 2) };
		if (!Number.isFinite(size) || size < 0 || body.length < lineEnd + 2 + size)
			return { data, terminated: false };
		data += body.slice(lineEnd + 2, lineEnd + 2 + size);
		offset = lineEnd + 2 + size + 2;
	}
}

async function readFirstChunkThenRelease(base: string): Promise<[string, string]> {
	const response = await fetch(`${base}/gated`);
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	const first = await reader.read();
	await (await fetch(`${base}/release`)).text();
	let rest = "";
	for (let next = await reader.read(); !next.done; next = await reader.read()) {
		rest += decoder.decode(next.value, { stream: true });
	}
	return [decoder.decode(first.value), rest];
}

async function echoBeforeUploadEnds(base: string): Promise<string> {
	const raw = await openRaw(base);
	raw.write(
		"POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nalpha\r\n",
	);
	await raw.waitFor(
		(received) => decodeChunked(splitResponse(received).body).data === "alpha",
	);
	raw.write("4\r\nbeta\r\n0\r\n\r\n");
	const done = await raw.waitFor(
		(received) => decodeChunked(splitResponse(received).body).terminated,
	);
	return decodeChunked(splitResponse(done).body).data;
}

describe("maligator:http streamed bodies", () => {
	let bin: string;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture: "tests/local/fetch_server_stream.js",
			name: "fetch-stream",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	describe("on a shared server", () => {
		let child: ReturnType<typeof spawn> | undefined;
		let base: string;
		beforeAll(async () => {
			child = spawn(bin, { stdio: ["ignore", "pipe", "pipe"] });
			let stderr = "";
			child.stderr?.on("data", (data: Buffer) => {
				stderr += data.toString();
			});
			try {
				base = `http://127.0.0.1:${await waitForPort(child)}`;
			} catch (error) {
				throw new Error(`server did not start: ${String(error)}\n${stderr}`, {
					cause: error,
				});
			}
		});
		afterAll(() => {
			child?.kill("SIGKILL");
		});

		it("sends a response chunk before its stream ends", async () => {
			expect(await readFirstChunkThenRelease(base)).toEqual(["first;", "second"]);
		});

		it("hands the handler request chunks while the upload continues", async () => {
			expect(await echoBeforeUploadEnds(base)).toBe("alphabeta");
		});

		it("echoes a multi-megabyte upload intact", async () => {
			const upload = randomBytes(6 * 1024 * 1024 + 7);
			const response = await fetch(`${base}/echo`, { method: "POST", body: upload });
			const echoed = Buffer.from(await response.arrayBuffer());
			const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
			expect(echoed.length).toBe(upload.length);
			expect(digest(echoed)).toBe(digest(upload));
		});

		it("reads a cloned streamed request twice", async () => {
			const response = await fetch(`${base}/clone`, { method: "POST", body: "twin" });
			expect(await response.text()).toBe("twin|twin");
		});

		it("frames a streamed response with its declared Content-Length", async () => {
			const raw = await openRaw(base);
			raw.write("GET /declared HTTP/1.1\r\nHost: x\r\n\r\n");
			const received = await raw.waitFor((text) => text.endsWith("0123456789"));
			const { head, body } = splitResponse(received);
			expect(head.toLowerCase()).toContain("content-length: 10");
			expect(head.toLowerCase()).not.toContain("transfer-encoding");
			expect(body).toBe("0123456789");
		});

		it("delimits a streamed response by connection close for HTTP/1.0", async () => {
			const raw = await openRaw(base);
			raw.write("GET /stream HTTP/1.0\r\nHost: x\r\n\r\n");
			const received = await raw.closed();
			const { head, body } = splitResponse(received);
			expect(head.toLowerCase()).not.toContain("transfer-encoding");
			expect(body).toBe("abcd");
		});
	});

	// curl paces an upload in 64 KiB writes after 100 Continue. That lines the body up
	// with the transport's 64 KiB read turns, so its last segment is decoded in a turn
	// that has no budget left; only some uploads hit it, hence the repetitions.
	it("answers paced uploads whose body ends on a read-turn boundary", async () => {
		await withServer(bin, {}, async (base) => {
			const piece = Buffer.alloc(65536, 0x61);
			const pieces = 16;
			for (let round = 0; round < 16; round++) {
				const raw = await openRaw(base);
				const length = pieces * piece.length;
				raw.write(
					`PUT /count HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\nExpect: 100-continue\r\n\r\n`,
				);
				await raw.waitFor((received) => received.includes("100 Continue\r\n\r\n"));
				for (let i = 0; i < pieces; i++) await raw.send(piece);
				const received = await raw.waitFor((text) => text.endsWith(`len=${length}`));
				expect(received).toContain("HTTP/1.1 200");
			}
		});
	});

	it("discards an unread request body and keeps the connection", async () => {
		await withServer(bin, {}, async (base) => {
			const raw = await openRaw(base);
			const unread = "u".repeat(600_000);
			raw.write(
				`POST /ignore HTTP/1.1\r\nHost: x\r\nContent-Length: ${unread.length}\r\n\r\n`,
			);
			raw.write(unread);
			raw.write("GET /stream HTTP/1.1\r\nHost: x\r\n\r\n");
			const received = await raw.waitFor((text) => text.includes("0\r\n\r\n"));
			const responses = received.split("HTTP/1.1 200").length - 1;
			expect(responses).toBe(2);
			expect(received).toContain("ignored");
		});
	});

	it("cancels the response stream when the client disconnects", async () => {
		await withServer(bin, {}, async (base) => {
			const controller = new AbortController();
			const response = await fetch(`${base}/endless`, { signal: controller.signal });
			const reader = response.body!.getReader();
			await reader.read();
			controller.abort();
			await reader.closed.catch(() => undefined);
			const deadline = Date.now() + 5_000;
			let cancelled = "false";
			while (cancelled !== "true" && Date.now() < deadline) {
				cancelled = await (await fetch(`${base}/cancelled`)).text();
			}
			expect(cancelled).toBe("true");
		});
	});

	it("closes the connection when a stream falls short of its declared length", async () => {
		await withServer(bin, {}, async (base) => {
			const raw = await openRaw(base);
			raw.write(
				"GET /short HTTP/1.1\r\nHost: x\r\n\r\nGET /stream HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			const received = await raw.closed();
			const { head, body } = splitResponse(received);
			expect(head).toMatch(/^HTTP\/1\.1 200(?: |\r\n)/);
			expect(head).toMatch(/\r\ncontent-length: 10(?:\r\n|$)/i);
			expect(body).toBe("0123");
		});
	});

	it("aborts a chunked response whose stream errors", async () => {
		await withServer(bin, {}, async (base) => {
			const raw = await openRaw(base);
			raw.write("GET /broken HTTP/1.1\r\nHost: x\r\n\r\n");
			const received = await raw.closed();
			const { head, body } = splitResponse(received);
			expect(head).toMatch(/^HTTP\/1\.1 200(?: |\r\n)/);
			expect(head).toMatch(/\r\ntransfer-encoding: chunked(?:\r\n|$)/i);
			expect(decodeChunked(body)).toEqual({ data: "partial", terminated: false });
		});
	});

	it("fails the read of a handler streaming a body past maxRequestBodySize", async () => {
		await withServer(bin, {}, async (base) => {
			const { capped } = (await (await fetch(`${base}/ports`)).json()) as {
				capped: number;
			};
			const raw = await openRaw(`http://127.0.0.1:${capped}`);
			raw.write("PUT /len HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n");
			raw.write(`400\r\n${"a".repeat(1024)}\r\n1\r\nb\r\n0\r\n\r\n`);
			await raw.closed();
			const deadline = Date.now() + 5_000;
			let failure = "";
			while (failure === "" && Date.now() < deadline) {
				failure = await (await fetch(`${base}/capped-failure`)).text();
			}
			expect(failure).toBe("TypeError");
		});
	});

	it("streams both directions under MAL_GC_STRESS + MAL_GC_VERIFY", async () => {
		await withServer(bin, STRESS_ENV, async (base) => {
			expect(await readFirstChunkThenRelease(base)).toEqual(["first;", "second"]);
			expect(await echoBeforeUploadEnds(base)).toBe("alphabeta");
			const clone = await fetch(`${base}/clone`, { method: "POST", body: "twin" });
			expect(await clone.text()).toBe("twin|twin");
			const counted = await fetch(`${base}/count`, {
				method: "POST",
				body: "x".repeat(70_000),
			});
			expect(await counted.text()).toBe("len=70000");
		});
	});
});
