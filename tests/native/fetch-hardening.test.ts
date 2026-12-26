import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, withServer } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fetch-hardening-"));

/**
 * Send raw bytes and collect everything the server writes back until it closes or
 * goes quiet. Node's fetch normalizes exactly the framing these tests are about, so
 * they speak the wire directly.
 */
function rawExchange(
	base: string,
	payload: string | Array<string | Buffer>,
	options: { quietMs?: number; destroyAfterFirstWrite?: boolean } = {},
): Promise<string> {
	const url = new URL(base);
	const writes = Array.isArray(payload) ? payload : [payload];
	const quietMs = options.quietMs ?? 250;
	return new Promise((resolve, reject) => {
		const socket = connect(Number(url.port), url.hostname);
		const chunks: Array<Buffer> = [];
		let quiet: NodeJS.Timeout | undefined;
		const settle = () => {
			clearTimeout(quiet);
			socket.destroy();
			resolve(Buffer.concat(chunks).toString("latin1"));
		};
		const bump = () => {
			clearTimeout(quiet);
			quiet = setTimeout(settle, quietMs);
		};
		socket.on("connect", () => {
			void (async () => {
				for (const write of writes) {
					if (socket.destroyed) break;
					socket.write(write);
					if (options.destroyAfterFirstWrite) {
						socket.destroy();
						resolve("");
						return;
					}
					if (writes.length > 1) {
						await new Promise<void>((done) => {
							setTimeout(done, 30);
						});
					}
				}
				bump();
			})().catch(reject);
		});
		socket.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			bump();
		});
		socket.on("end", settle);
		socket.on("close", settle);
		// A refused upload closes the socket mid-write; the response already sent is
		// still what we want to assert on.
		socket.on("error", () => settle());
		setTimeout(() => reject(new Error("raw exchange timeout")), 15000).unref?.();
	});
}

function statusLine(response: string): string {
	return response.split("\r\n", 1)[0] ?? "";
}

function statusCode(response: string): number {
	return Number(/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(statusLine(response))?.[1]);
}

/**
 * Send a request head and its body only once the server's first answer is a 100
 * Continue, as a client that waits on `Expect: 100-continue` does. Resolves with
 * that first head, everything after it, and whether the server closed.
 */
function expectingExchange(
	base: string,
	head: string,
	body: string | Buffer,
): Promise<{ first: string; rest: string; closed: boolean }> {
	const url = new URL(base);
	return new Promise((resolve) => {
		const socket = connect(Number(url.port), url.hostname);
		let received = "";
		let first: string | undefined;
		let closed = false;
		let quiet: NodeJS.Timeout | undefined;
		const settle = () => {
			clearTimeout(quiet);
			clearTimeout(deadline);
			socket.destroy();
			resolve({
				first: first ?? "",
				rest: first === undefined ? received : received.slice(first.length),
				closed,
			});
		};
		const deadline = setTimeout(settle, 3000);
		socket.on("connect", () => socket.write(head));
		socket.on("data", (chunk: Buffer) => {
			received += chunk.toString("latin1");
			if (first === undefined && received.includes("\r\n\r\n")) {
				first = received.slice(0, received.indexOf("\r\n\r\n") + 4);
				if (statusCode(first) === 100) socket.write(body);
			}
			clearTimeout(quiet);
			quiet = setTimeout(settle, 300);
		});
		socket.on("close", () => {
			closed = true;
			settle();
		});
		socket.on("error", () => undefined);
	});
}

// Defensive regressions for the maligator:http transport. Each case asserts that a
// hostile or awkward message is *refused* or handled safely, and that the server
// keeps serving afterwards — never that some smuggled request becomes reachable.
describe("maligator:http serve hardening", () => {
	let bin: string;
	let limitsBin: string;
	let bodyLimitsBin: string;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture: "tests/local/fetch_server_hardening.js",
			name: "fetch-hardening",
			mainFile: HOST_MAIN,
			outDir,
		});
		limitsBin = buildNativeBinary({
			fixture: "tests/local/fetch_server_limits.js",
			name: "fetch-limits",
			mainFile: HOST_MAIN,
			outDir,
		});
		bodyLimitsBin = buildNativeBinary({
			fixture: "tests/local/fetch_server_body_limits.js",
			name: "fetch-body-limits",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("refuses a hostname it would have to narrow to bind", async () => {
		await withServer(bin, {}, async (base) => {
			const response = await rawExchange(
				base,
				"GET /hostname-refusal HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
			);
			expect(statusCode(response)).toBe(200);
			expect(response.endsWith("\r\n\r\nTypeError")).toBe(true);
		});
	});

	// The transport bounds used to be reachable only from the native test main, so a
	// JS application had no way to tighten them. Zero still selects the engine
	// default for each field — a bound can be retuned but never switched off.
	it("applies validated serve transport limits", async () => {
		await withServer(limitsBin, {}, async (base) => {
			const url = new URL(base);
			const connectProbe = () => {
				const socket = connect(Number(url.port), url.hostname);
				const connected = once(socket, "connect");
				let response = "";
				const data = new Promise<void>((resolve) => {
					socket.on("data", (chunk: Buffer) => {
						response += chunk.toString("latin1");
						resolve();
					});
				});
				socket.on("error", () => undefined);
				const closed = new Promise<string>((resolve) => {
					socket.once("close", () => resolve(response));
				});
				return { socket, connected, data, closed };
			};
			const beforeDeadline = async <T>(observation: Promise<T>, timeout: number) => {
				let timer: NodeJS.Timeout | undefined;
				try {
					return await Promise.race([
						observation,
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() => reject(new Error("socket deadline elapsed")),
								timeout,
							);
						}),
					]);
				} finally {
					clearTimeout(timer);
				}
			};

			const held = connectProbe();
			try {
				await beforeDeadline(held.connected, 3000);
				held.socket.write("GET /limits HTTP/1.1\r\nHost: x\r\n\r\n");
				await beforeDeadline(held.data, 3000);

				// maxConnections: 1 — the slot is taken, so this socket is dropped unread.
				const refused = connectProbe();
				try {
					await beforeDeadline(refused.connected, 1500);
					refused.socket.write("GET /limits HTTP/1.1\r\nHost: x\r\n\r\n");
					expect(await beforeDeadline(refused.closed, 1500)).toBe("");
				} finally {
					refused.socket.destroy();
				}

				// keepAliveTimeout: 400 — well under the 5s engine default.
				const response = await beforeDeadline(held.closed, 3000);
				expect(statusCode(response)).toBe(200);
				expect(response.slice(response.indexOf("\r\n\r\n") + 4)).toBe(
					"RangeError,RangeError,TypeError,RangeError,RangeError,RangeError",
				);
			} finally {
				held.socket.destroy();
			}
		});
	});

	it("keeps an active keep-alive connection past its first idle deadline", async () => {
		await withServer(limitsBin, {}, async (base) => {
			const url = new URL(base);
			const socket = connect(Number(url.port), url.hostname);
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", () => resolve());
				socket.once("error", reject);
			});
			let received = "";
			socket.on("data", (chunk: Buffer) => {
				received += chunk.toString("latin1");
			});
			const closed = new Promise<number>((resolve) => {
				socket.once("close", () => resolve(Date.now()));
			});
			const responses = () => received.split("HTTP/1.1 200").length - 1;
			// keepAliveTimeout: 400 — each exchange lands well inside the idle window
			// and the series spans three of them.
			for (let exchange = 1; exchange <= 6; exchange++) {
				socket.write("GET /limits HTTP/1.1\r\nHost: x\r\n\r\n");
				const deadline = Date.now() + 2000;
				while (responses() < exchange && Date.now() < deadline) {
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 10);
					});
				}
				expect(responses()).toBe(exchange);
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 200);
				});
			}
			expect(socket.destroyed).toBe(false);
			const idleSince = Date.now();
			const closedAt = await Promise.race([
				closed,
				new Promise<number>((resolve) => {
					setTimeout(() => resolve(Number.POSITIVE_INFINITY), 3000);
				}),
			]);
			socket.destroy();
			expect(closedAt - idleSince).toBeLessThan(1500);
		});
	});

	// maligator:http and node:http share one llhttp parser, so the ambiguous framing that
	// creates proxy differentials must be rejected here too, not just in the codec
	// unit test. These are single malformed messages, not a smuggling chain.
	it("rejects ambiguous request framing at the transport", async () => {
		await withServer(bin, {}, async (base) => {
			const conflicting = await rawExchange(
				base,
				"POST /len HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n" +
					"Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
			);
			expect(statusLine(conflicting)).toContain("400");

			const bareLf = await rawExchange(base, "GET /ok HTTP/1.1\nHost: x\n\n");
			expect(statusLine(bareLf)).toContain("400");

			const spaceBeforeColon = await rawExchange(
				base,
				"GET /ok HTTP/1.1\r\nHost : x\r\n\r\n",
			);
			expect(statusLine(spaceBeforeColon)).toContain("400");

			const obsFold = await rawExchange(
				base,
				"GET /ok HTTP/1.1\r\nHost: x\r\n X-Folded: y\r\n\r\n",
			);
			expect(statusLine(obsFold)).toContain("400");

			const duplicateLength = await rawExchange(
				base,
				"POST /len HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n" +
					"Content-Length: 2\r\n\r\nab",
			);
			expect(statusLine(duplicateLength)).toContain("400");

			// The server is still healthy after every rejection.
			expect(await (await fetch(`${base}/ok`)).text()).toBe("ok");
		});
	});

	// The old in-place dechunker corrupted its own buffer when a body arrived in
	// pieces, turning a valid request into a 400.
	it("decodes a chunked body split across TCP writes", async () => {
		await withServer(bin, {}, async (base) => {
			const response = await rawExchange(base, [
				"POST /len HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n",
				"5\r\nHELLO\r\n",
				"6\r\n WORLD\r\n",
				"0\r\n\r\n",
			]);
			expect(statusLine(response)).toContain("200");
			expect(response).toContain("len=11");
		});
	});

	// The connection may be freed while a handler promise is still pending. Settling
	// onto a dead connection must be a no-op, not a use-after-free.
	it("survives a disconnect before the handler promise settles", async () => {
		await withServer(bin, {}, async (base) => {
			for (let i = 0; i < 8; i++) {
				await rawExchange(base, "GET /slow HTTP/1.1\r\nHost: x\r\n\r\n", {
					destroyAfterFirstWrite: true,
				});
			}
			// Give every abandoned promise time to settle onto its dead connection.
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 200);
			});
			expect(await (await fetch(`${base}/ok`)).text()).toBe("ok");

			// Same again, but abort through fetch so the request is fully framed first.
			await Promise.all(
				Array.from({ length: 4 }, async () => {
					const controller = new AbortController();
					const pending = fetch(`${base}/slow`, { signal: controller.signal });
					setTimeout(() => controller.abort(), 5);
					await pending.catch(() => undefined);
				}),
			);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 200);
			});
			expect(await (await fetch(`${base}/ok`)).text()).toBe("ok");
		});
	});

	// request.url is composed from the Host header and the request target. It used to
	// be measured into a fixed stack buffer, so a long target read past its end.
	it("composes request.url exactly and refuses over-long targets", async () => {
		await withServer(bin, {}, async (base) => {
			const query = "q".repeat(4000);
			const target = `/url?${query}`;
			const response = await rawExchange(
				base,
				`GET ${target} HTTP/1.1\r\nHost: probe.test\r\nConnection: close\r\n\r\n`,
			);
			expect(statusLine(response)).toContain("200");
			const body = response.slice(response.indexOf("\r\n\r\n") + 4);
			expect(body).toBe(`http://probe.test${target}`);

			const tooLong = await rawExchange(
				base,
				`GET /url?${"q".repeat(9000)} HTTP/1.1\r\nHost: x\r\n\r\n`,
			);
			expect(statusLine(tooLong)).toContain("414");

			expect(await (await fetch(`${base}/ok`)).text()).toBe("ok");
		});
	});

	// request.url is the origin the application authorizes against. Anything that
	// could make it parse as a different origin than the bytes on the wire — or that
	// leaves two Host fields for a proxy and the application to disagree over — is
	// refused before a handler ever sees it.
	it("validates the Host header as a single URI authority", async () => {
		await withServer(bin, {}, async (base) => {
			const rejected = [
				"Host: probe.test/evil",
				"Host: probe.test#evil",
				"Host: probe.test?evil",
				"Host: user@probe.test",
				"Host: probe test",
				"Host: probe.test:",
				"Host: probe.test:0x50",
				"Host: probe.test:99999",
				"Host: [::1",
				"Host: ::1",
				"Host: probe\ttest",
				"Host:",
			];
			for (const header of rejected) {
				const response = await rawExchange(
					base,
					`GET /url HTTP/1.1\r\n${header}\r\nConnection: close\r\n\r\n`,
				);
				expect(statusLine(response), header).toContain("400");
			}

			// Duplicate Host is refused on every version, so no proxy/application
			// split is possible — not even where HTTP/1.0 permits a missing field.
			const duplicate11 = await rawExchange(
				base,
				"GET /url HTTP/1.1\r\nHost: a.test\r\nHost: b.test\r\n\r\n",
			);
			expect(statusLine(duplicate11)).toContain("400");
			const duplicate10 = await rawExchange(
				base,
				"GET /url HTTP/1.0\r\nHost: a.test\r\nHost: b.test\r\n\r\n",
			);
			expect(statusLine(duplicate10)).toContain("400");

			// A missing HTTP/1.0 Host keeps the localhost fallback; the bound URL and
			// the composed URL are the same selection in every accepted case.
			const legacy = await rawExchange(base, "GET /url HTTP/1.0\r\n\r\n");
			expect(statusLine(legacy)).toContain("200");
			expect(legacy.slice(legacy.indexOf("\r\n\r\n") + 4)).toBe("http://localhost/url");

			for (const authority of ["probe.test:8080", "[::1]:8080", "[2001:db8::1]"]) {
				const accepted = await rawExchange(
					base,
					`GET /url HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`,
				);
				expect(statusLine(accepted), authority).toContain("200");
				expect(accepted.slice(accepted.indexOf("\r\n\r\n") + 4)).toBe(
					`http://${authority}/url`,
				);
			}

			expect(await (await fetch(`${base}/ok`)).text()).toBe("ok");
		});
	});

	// Response.error() is status 0: serializing it verbatim emits "HTTP/1.1 0" and
	// desynchronizes the peer's response queue.
	it("answers a network-error Response with a real 5xx", async () => {
		await withServer(bin, {}, async (base) => {
			const response = await rawExchange(
				base,
				"GET /network-error HTTP/1.1\r\nHost: x\r\n\r\n" +
					"GET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			expect(statusLine(response)).toMatch(/^HTTP\/1\.1 5\d\d/);
			// The queue never shifted: the follow-up request still lines up.
			expect(response.split("HTTP/1.1 ").filter((p) => p.length > 0).length).toBe(2);

			const direct = await fetch(`${base}/network-error`);
			expect(direct.status).toBe(500);
		});
	});

	// llhttp reports framing errors after the head too (a bad chunk size, a body that
	// contradicts its declared length). A bare FIN there is indistinguishable from a
	// crashed server, so the peer gets a status line as long as none was sent yet.
	it("answers a post-head framing error with 400 before closing", async () => {
		await withServer(bin, {}, async (base) => {
			const badChunk = await rawExchange(base, [
				"POST /len HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n",
				"zz\r\nHELLO\r\n",
			]);
			expect(statusLine(badChunk)).toContain("400");
			// Exactly one response: the 400 must not be followed by the handler's.
			expect(badChunk.split("HTTP/1.1 ").filter((p) => p.length > 0).length).toBe(1);

			// The same error after the application already answered can only close,
			// because a second status line would desynchronize the peer.
			const afterResponse = await rawExchange(base, [
				"GET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
				"GET /ok HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n" +
					"Transfer-Encoding: chunked\r\n\r\n",
			]);
			expect(statusLine(afterResponse)).toContain("200");
			expect(afterResponse.split("HTTP/1.1 ").filter((p) => p.length > 0).length).toBe(2);

			expect(await (await fetch(`${base}/ok`)).text()).toBe("ok");
		});
	});

	// llhttp 9.4.3 keeps reporting every header byte, so a codec limit must fail the
	// message rather than silently drop the tail: a hidden Content-Length or
	// Transfer-Encoding past the cutoff is exactly how a request smuggles framing.
	it("fails rather than truncating a head past the header budgets", async () => {
		await withServer(bin, {}, async (base) => {
			// Past the default 1000-field count, within the byte budget.
			const manyFields = [
				"GET /ok HTTP/1.1\r\nHost: x\r\n",
				...Array.from({ length: 1100 }, (_, i) => `X${i}: v\r\n`),
				"Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
			].join("");
			expect(statusLine(await rawExchange(base, manyFields))).toContain("431");

			const hugeValue =
				`GET /ok HTTP/1.1\r\nHost: x\r\nX-Pad: ${"v".repeat(32 * 1024)}\r\n` +
				"Content-Length: 0\r\n\r\n";
			expect(statusLine(await rawExchange(base, hugeValue))).toContain("431");

			const hugeHead = [
				"GET /ok HTTP/1.1\r\nHost: x\r\n",
				...Array.from({ length: 200 }, (_, i) => `X-Pad-${i}: ${"v".repeat(512)}\r\n`),
				"Content-Length: 0\r\n\r\n",
			].join("");
			expect(statusLine(await rawExchange(base, hugeHead))).toContain("431");

			expect(await (await fetch(`${base}/ok`)).text()).toBe("ok");
		});
	});

	it("accepts realistic request heads that spill inline codec storage", async () => {
		await withServer(bin, {}, async (base) => {
			const headers = Array.from(
				{ length: 24 },
				(_, index) => `X-Browser-${index}: ${"v".repeat(64)}\r\n`,
			).join("");
			const response = await rawExchange(
				base,
				`GET /ok HTTP/1.1\r\nHost: x\r\n${headers}\r\n`,
			);
			expect(statusLine(response)).toContain("200");
			expect(response).toContain("ok");
		});
	});

	// A body where none is allowed shifts every following response on a reused
	// connection. Assert the wire carries no forbidden bytes and that the next
	// pipelined request still lines up.
	it("never sends a body for HEAD or an entity-forbidden status", async () => {
		await withServer(bin, {}, async (base) => {
			const head = await rawExchange(
				base,
				"HEAD /head HTTP/1.1\r\nHost: x\r\n\r\nGET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			// HEAD mirrors what GET would advertise, but transmits nothing.
			expect(head).toMatch(/^HTTP\/1\.1 200[^\r]*\r\n/);
			expect(head.toLowerCase()).toContain("content-length: 8");
			expect(head).not.toContain("headbody");
			// The follow-up response is intact, so the response queue never shifted.
			const responses = head.split("HTTP/1.1 ").filter((part) => part.length > 0);
			expect(responses.length).toBe(2);
			expect(responses[1]).toContain("ok");

			const noContent = await rawExchange(
				base,
				"GET /no-content HTTP/1.1\r\nHost: x\r\n\r\nGET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			expect(statusLine(noContent)).toContain("204");
			// RFC 9110: a 204 must not carry Content-Length.
			expect(
				noContent.slice(0, noContent.indexOf("\r\n\r\n")).toLowerCase(),
			).not.toContain("content-length");
			expect(noContent.split("HTTP/1.1 ").filter((p) => p.length > 0).length).toBe(2);

			const notModified = await rawExchange(
				base,
				"GET /not-modified HTTP/1.1\r\nHost: x\r\n\r\nGET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			expect(statusLine(notModified)).toContain("304");
			expect(
				notModified.slice(0, notModified.indexOf("\r\n\r\n")).toLowerCase(),
			).not.toContain("content-length");
			expect(notModified.split("HTTP/1.1 ").filter((p) => p.length > 0).length).toBe(2);
		});
	});

	it("advertises the length a bodiless HEAD or 304 answer declares", async () => {
		const head = (response: string) =>
			response.slice(0, response.indexOf("\r\n\r\n")).toLowerCase();
		await withServer(bin, {}, async (base) => {
			const declared = await rawExchange(
				base,
				"HEAD /declared-length HTTP/1.1\r\nHost: x\r\n\r\nGET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			expect(head(declared)).toContain("content-length: 12345");
			const responses = declared.split("HTTP/1.1 ").filter((part) => part.length > 0);
			expect(responses.length).toBe(2);
			expect(responses[1]).toContain("ok");

			// An ambiguous length is not repeated; HEAD falls back to the empty body.
			const malformed = await rawExchange(
				base,
				"HEAD /malformed-length HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
			);
			expect(head(malformed)).toContain("content-length: 0");
			expect(head(malformed)).not.toContain("12345");

			const notModified = await rawExchange(
				base,
				"GET /not-modified-length HTTP/1.1\r\nHost: x\r\n\r\nGET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			expect(statusLine(notModified)).toContain("304");
			expect(head(notModified)).toContain("content-length: 8");
			expect(notModified.split("HTTP/1.1 ").filter((p) => p.length > 0).length).toBe(2);
		});
	});

	it("validates maxRequestBodySize like the other serve options", async () => {
		await withServer(bodyLimitsBin, {}, async (base) => {
			const response = await fetch(`${base}/validation`);
			expect(await response.text()).toBe(
				"RangeError,TypeError,RangeError,RangeError,RangeError,accepted,accepted",
			);
		});
	});

	it("caps the request body at maxRequestBodySize", async () => {
		await withServer(bodyLimitsBin, {}, async (base) => {
			const declared = await rawExchange(
				base,
				"PUT /len HTTP/1.1\r\nHost: x\r\nContent-Length: 1025\r\n\r\n",
			);
			expect(statusLine(declared)).toContain("413");

			const chunked = await rawExchange(base, [
				"PUT /len HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n",
				`400\r\n${"a".repeat(1024)}\r\n`,
				"1\r\nb\r\n0\r\n\r\n",
			]);
			expect(statusLine(chunked)).toContain("413");

			const atCap = await fetch(`${base}/len`, { method: "PUT", body: "c".repeat(1024) });
			expect(await atCap.text()).toBe("len=1024");
		});
	});

	it("defaults maxRequestBodySize to 128 MiB and lifts it for Infinity", async () => {
		await withServer(bodyLimitsBin, {}, async (base) => {
			const ports = (await (await fetch(`${base}/ports`)).json()) as Record<
				string,
				number
			>;
			const at = (name: string) => `http://127.0.0.1:${ports[name]}`;
			const upload = (length: number) =>
				`PUT /len HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\nExpect: 100-continue\r\n\r\n`;

			// A declared length the cap admits is invited; the body is never sent.
			const atDefault = await expectingExchange(at("defaults"), upload(134217728), "");
			expect(statusCode(atDefault.first)).toBe(100);
			const pastDefault = await rawExchange(
				at("defaults"),
				"PUT /len HTTP/1.1\r\nHost: x\r\nContent-Length: 134217729\r\n\r\n",
			);
			expect(statusCode(pastDefault)).toBe(413);
			const unlimited = await expectingExchange(at("unlimited"), upload(2 ** 40), "");
			expect(statusCode(unlimited.first)).toBe(100);

			const body = new Uint8Array(17_000_000).fill(0x64);
			const raised = await fetch(`${at("raised")}/len`, { method: "PUT", body });
			expect(await raised.text()).toBe("len=17000000");
		});
	});

	it("invites an expecting upload with 100 Continue", async () => {
		await withServer(bodyLimitsBin, {}, async (base) => {
			const invited = await expectingExchange(
				base,
				"PUT /len HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\nExpect: 100-continue\r\n\r\n",
				"0123456789",
			);
			expect(statusCode(invited.first)).toBe(100);
			expect(statusCode(invited.rest)).toBe(200);
			expect(invited.rest).toContain("len=10");
			expect(invited.closed).toBe(false);

			// HTTP/1.0 has no interim responses: the client sends its body unasked.
			const legacy = await rawExchange(
				base,
				"PUT /len HTTP/1.0\r\nHost: x\r\nContent-Length: 10\r\nExpect: 100-continue\r\n\r\n0123456789",
			);
			expect(statusCode(legacy)).toBe(200);
			expect(legacy).not.toMatch(/(?:^|\r\n)HTTP\/1\.[01] 100(?: |\r\n)/);
			expect(legacy).toContain("len=10");
		});
	});

	it("refuses an expecting upload past the cap without inviting it", async () => {
		await withServer(bodyLimitsBin, {}, async (base) => {
			const refused = await expectingExchange(
				base,
				"PUT /len HTTP/1.1\r\nHost: x\r\nContent-Length: 1025\r\nExpect: 100-continue\r\n\r\n",
				"never sent",
			);
			expect(statusLine(refused.first)).toContain("413");
			expect(refused.rest).not.toContain("HTTP/1.1");
			expect(refused.closed).toBe(true);
		});
	});

	it("answers an expectation it cannot meet with 417", async () => {
		await withServer(bodyLimitsBin, {}, async (base) => {
			const response = await rawExchange(
				base,
				"PUT /len HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nExpect: fictional-extension\r\n\r\nGET /len HTTP/1.1\r\nHost: x\r\n\r\n",
			);
			const responses = response.split("HTTP/1.1 ").filter((part) => part.length > 0);
			expect(statusCode(response)).toBe(417);
			expect(responses.length).toBe(2);
			expect(responses[1]).toContain("len=0");
		});
	});
});
