import { mkdtempSync } from "node:fs";
import { Agent, get as httpGet } from "node:http";
import { connect } from "node:net";
import type { Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, SERVER_MAIN, withServer } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-server-"));

// Callback-driven HTTP/1.1 server loop (fixed response), driven by Node's fetch.
describe("HTTP server loop", () => {
	let bin: string;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture: "tests/local/fibertest_stub.js",
			name: "servertest",
			mainFile: SERVER_MAIN,
			outDir,
		});
	});

	it("serves GET, POST, and reuses keep-alive connections", async () => {
		await withServer(bin, {}, async (base) => {
			const get = await fetch(`${base}/hello`);
			expect(get.status).toBe(200);
			expect(await get.text()).toContain("GET /hello");

			const post = await fetch(`${base}/api/x`, { method: "POST", body: "payload" });
			expect(post.status).toBe(200);
			expect(await post.text()).toContain("POST /api/x");

			const agent = new Agent({ keepAlive: true, maxSockets: 1 });
			const request = (target: string) =>
				new Promise<{ socket: Socket | null; status: number | undefined; body: string }>(
					(resolve, reject) => {
						const req = httpGet(`${base}${target}`, { agent }, (response) => {
							const socket = response.socket;
							let body = "";
							response.setEncoding("utf8");
							response.on("data", (text: string) => {
								body += text;
							});
							response.once("error", reject);
							response.once("end", () =>
								resolve({ socket, status: response.statusCode, body }),
							);
						});
						req.setTimeout(2000, () =>
							req.destroy(new Error(`HTTP timeout for ${target}`)),
						);
						req.once("error", reject);
					},
				);
			try {
				const first = await request("/keep-alive/first");
				const second = await request("/keep-alive/second");
				expect(first.status).toBe(200);
				expect(first.body).toContain("/keep-alive/first");
				expect(second.status).toBe(200);
				expect(second.body).toContain("/keep-alive/second");
				expect(first.socket).not.toBeNull();
				expect(second.socket).toBe(first.socket);
			} finally {
				agent.destroy();
			}
		});
	});

	// A complete request whose peer stops reading used to cancel every deadline: the
	// response sat in the write queue and the connection slot was never returned.
	it("reaps a connection whose response stalls mid-flight", async () => {
		await withServer(bin, { MAL_HTTP_TEST_LIMITS: "1" }, async (base) => {
			const url = new URL(base);
			const open = (): Promise<Socket> =>
				new Promise((resolve, reject) => {
					const socket = connect(Number(url.port), url.hostname);
					socket.once("connect", () => resolve(socket));
					socket.once("error", reject);
				});

			// Paused before the request goes out, so the kernel receive buffer fills
			// and the server's write blocks with the response only partly sent.
			const stalled = await open();
			stalled.pause();
			stalled.on("error", () => undefined);
			stalled.write("GET /stall HTTP/1.1\r\nHost: x\r\n\r\n");

			// maxConnections=1 makes the single slot the observable: nothing else can
			// be served until the stalled transaction is reaped by its own deadline.
			const deadline = Date.now() + 5000;
			let served = "";
			while (served === "" && Date.now() < deadline) {
				const probe = await open();
				probe.on("error", () => undefined);
				probe.write("GET /probe HTTP/1.1\r\nHost: x\r\n\r\n");
				served = await new Promise<string>((resolve) => {
					const chunks: Array<Buffer> = [];
					const timer = setTimeout(() => {
						probe.destroy();
						resolve(Buffer.concat(chunks).toString("latin1"));
					}, 100);
					probe.on("data", (chunk: Buffer) => chunks.push(chunk));
					probe.once("close", () => {
						clearTimeout(timer);
						resolve(Buffer.concat(chunks).toString("latin1"));
					});
				});
			}
			stalled.destroy();
			expect(served).toContain("HTTP/1.1 200");
			expect(served).toContain("/probe");
		});
	});

	it("bounds connection count and incomplete request lifetimes", async () => {
		await withServer(bin, { MAL_HTTP_TEST_LIMITS: "1" }, async (base) => {
			const url = new URL(base);
			const open = (): Promise<Socket> =>
				new Promise((resolve, reject) => {
					const socket = connect(Number(url.port), url.hostname);
					socket.once("connect", () => resolve(socket));
					socket.once("error", reject);
				});
			const closed = (socket: Socket): Promise<string> =>
				new Promise((resolve, reject) => {
					const chunks: Array<Buffer> = [];
					if (socket.destroyed) {
						resolve("");
						return;
					}
					const timeout = setTimeout(() => {
						socket.destroy();
						reject(new Error("HTTP limit did not close the socket"));
					}, 2000);
					socket.on("data", (chunk: Buffer) => chunks.push(chunk));
					socket.once("close", () => {
						clearTimeout(timeout);
						resolve(Buffer.concat(chunks).toString("latin1"));
					});
					socket.once("error", () => undefined);
				});

			// One partial header occupies the single connection slot; the next
			// accepted socket is dropped instead of allocating another connection.
			const held = await open();
			const heldClosed = closed(held);
			held.write("G");
			const refused = await open();
			const refusedClosed = closed(refused);
			refused.write("GET /overflow HTTP/1.1\r\nHost: x\r\n\r\n");
			const firstClose = await Promise.race([
				refusedClosed.then((response) => ({ socket: "overflow", response })),
				heldClosed.then((response) => ({ socket: "held", response })),
			]);
			await Promise.all([refusedClosed, heldClosed]);
			expect(firstClose).toEqual({ socket: "overflow", response: "" });

			// A complete head with an incomplete body has its own absolute deadline.
			const body = await open();
			body.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\nx");
			await closed(body);

			// After a response, an otherwise reusable idle connection is reaped.
			const idle = await open();
			idle.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
			const response = await closed(idle);
			expect(response).toContain("HTTP/1.1 200");
		});
	});
});
