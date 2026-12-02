import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { ADDRCONFIG } from "node:dns";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { constants, deflateRawSync, inflateRawSync } from "node:zlib";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN } from "../../src/test-harness.ts";

const directory = mkdtempSync(join(tmpdir(), "mal-websocket-transfer-"));
const fixture = "tests/local/websocket-transfer.mjs";
const exec = promisify(execFile);
const tail = Buffer.from([0, 0, 255, 255]);
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		outDir: directory,
		mainFile: HOST_MAIN,
		name: "transfer",
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function frame(flags: number, body: Buffer | string) {
	const bytes = Buffer.from(body);
	const header =
		bytes.length < 126
			? Buffer.from([flags, bytes.length])
			: Buffer.from([flags, 126, bytes.length >> 8, bytes.length & 255]);
	return Buffer.concat([header, bytes]);
}

interface Peer {
	extensions?: string;
	open(socket: Duplex): void;
	receive(socket: Duplex, flags: number, body: Buffer): void;
}

async function session(
	peer: Peer,
	scenario: string,
	native: boolean,
	bind = "127.0.0.1",
	host = bind,
) {
	const server = createServer();
	const sockets = new Set<Duplex>();
	let peerError: Error | undefined;
	server.on("upgrade", (req, socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		try {
			expect(req.headers["sec-websocket-extensions"]).toBe(
				"permessage-deflate; client_max_window_bits",
			);
			const accept = createHash("sha1")
				.update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			const headers = [
				"HTTP/1.1 101 Switching Protocols",
				"Connection: Upgrade",
				"Upgrade: websocket",
				`Sec-WebSocket-Accept: ${accept}`,
			];
			if (peer.extensions) headers.push(`Sec-WebSocket-Extensions: ${peer.extensions}`);
			socket.write(`${headers.join("\r\n")}\r\n\r\n`);
			peer.open(socket);
		} catch (error) {
			peerError = error instanceof Error ? error : new Error(String(error));
			socket.destroy();
		}
		let buffer: Buffer = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			try {
				buffer = Buffer.concat([buffer, chunk]);
				while (buffer.length >= 2) {
					const flags = buffer.readUInt8(0);
					const size = buffer.readUInt8(1) & 127;
					const at = size === 127 ? 10 : size === 126 ? 4 : 2;
					if (buffer.length < at + 4) break;
					const length =
						size === 127
							? Number(buffer.readBigUInt64BE(2))
							: size === 126
								? buffer.readUInt16BE(2)
								: size;
					if (buffer.length < at + 4 + length) break;
					expect(buffer.readUInt8(1) & 128).toBe(128);
					const mask = buffer.subarray(at, at + 4);
					const body = buffer.subarray(at + 4, at + 4 + length);
					for (let i = 0; i < body.length; i++)
						body[i] = body.readUInt8(i) ^ mask.readUInt8(i % 4);
					buffer = buffer.subarray(at + 4 + length);
					peer.receive(socket, flags, body);
					if (flags === 0x88) socket.end(frame(0x88, body));
				}
			} catch (error) {
				peerError = error instanceof Error ? error : new Error(String(error));
				socket.destroy();
			}
		});
	});
	try {
		server.listen(0, bind);
		await once(server, "listening");
		const port = (server.address() as AddressInfo).port;
		const url = `ws://${host.includes(":") ? `[${host}]` : host}:${port}/`;
		const { stdout } = await exec(
			native ? binary : process.execPath,
			native ? [] : [fixture],
			{
				env: { ...process.env, WS_URL: url, WS_CASE: scenario },
				timeout: 10000,
			},
		);
		if (peerError) throw peerError;
		return stdout;
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((done) => {
			server.close(() => done());
		});
	}
}

it.each([true, false])(
	"exchanges mixed and fragmented messages with no-context-takeover %s",
	async (reset) => {
		// The second compressed message can refer back to the entire first message.
		const text = Buffer.from(
			Array.from({ length: 12 }, (_, i) =>
				createHash("sha256").update(String(i)).digest("hex"),
			).join(""),
		);
		const messages = [text, Buffer.from("plain"), text, Buffer.alloc(0)];
		const takeover = reset
			? "; server_no_context_takeover; client_no_context_takeover"
			: "";
		const extensions = `permessage-deflate; server_max_window_bits=11; client_max_window_bits=11${takeover}`;
		async function exchange(native: boolean) {
			let index = 0;
			let pong = false;
			let history: Buffer = Buffer.alloc(0);
			function send(socket: Duplex) {
				const message = messages[index];
				if (message === undefined) {
					socket.write(frame(0x81, "done"));
				} else if (index === 1) {
					socket.write(frame(0x81, message));
				} else {
					const compressed = deflateRawSync(message, {
						windowBits: 11,
						dictionary: !reset && index === 2 ? text : undefined,
						finishFlush: constants.Z_SYNC_FLUSH,
					}).subarray(0, -4);
					if (index === 0)
						socket.write(
							Buffer.concat([
								frame(0x41, compressed.subarray(0, 7)),
								frame(0x89, "p"),
								frame(0x80, compressed.subarray(7)),
							]),
						);
					else socket.write(frame(0xc2, compressed));
				}
			}
			const output = await session(
				{
					extensions,
					open: send,
					receive(socket, flags, body) {
						if (flags === 0x88) return;
						if (flags === 0x8a) {
							expect(body.toString()).toBe("p");
							pong = true;
							return;
						}
						const compressed = Boolean(flags & 0x40);
						expect(flags & ~0x40).toBe(index < 2 ? 0x81 : 0x82);
						if (native) expect(compressed).toBe(true);
						const actual = compressed
							? inflateRawSync(Buffer.concat([body, tail]), {
									windowBits: 11,
									dictionary: reset ? undefined : history,
									finishFlush: constants.Z_SYNC_FLUSH,
								})
							: body;
						expect(actual).toEqual(messages[index++]);
						history = Buffer.concat([history, actual]).subarray(-2048);
						send(socket);
					},
				},
				"compressed",
				native,
			);
			expect(index).toBe(messages.length);
			expect(pong).toBe(true);
			expect(output).toContain(`open ${extensions}\n`);
			expect(output).toContain("close 1000 true");
			return output;
		}
		expect(await exchange(true)).toBe(await exchange(false));
	},
);

it("closes with 1009 when the declared message exceeds the receive budget", async () => {
	for (const native of [false, true]) {
		let close = 0;
		const output = await session(
			{
				open(socket) {
					const header = Buffer.from([0x82, 127, 0, 0, 0, 0, 0, 0, 0, 0]);
					header.writeBigUInt64BE(128n * 1024n * 1024n + 1n, 2);
					socket.write(header);
				},
				receive(_socket, flags, body) {
					if (flags === 0x88) close = body.readUInt16BE();
				},
			},
			"size",
			native,
		);
		expect(close).toBe(1009);
		expect(output).toContain("close 1006 false");
	}
});

it("drains the reported application bytes in order after the peer resumes reading", async () => {
	async function transfer(native: boolean) {
		let received = 0;
		const result = await session(
			{
				open(socket) {
					socket.pause();
					setTimeout(() => socket.resume(), 50);
				},
				receive(socket, flags, body) {
					if (flags === 0x88) return;
					expect(flags).toBe(0x82);
					expect(body.length).toBe(512 * 1024);
					expect(body[0]).toBe(received++);
					if (received === 16) socket.write(frame(0x81, "done"));
				},
			},
			"slow",
			native,
		);
		expect(received).toBe(16);
		expect(result).toContain("queued 16 8388608\ndrained 0\nclose 1000 true");
		return result;
	}
	expect(await transfer(true)).toBe(await transfer(false));
});

it("fails an over-budget send without charging its payload to bufferedAmount", async () => {
	const output = await session({ open() {}, receive() {} }, "limit", true);
	expect(output).toContain("queued 33 16777216\nerror\nclose 1006 false");
});

it("connects through localhost when only the other address family accepts", async (ctx) => {
	const addresses = await lookup("localhost", { all: true });
	const first = addresses[0];
	const alternate = addresses.find(({ family }) => family !== first?.family);
	if (!first || !alternate) return ctx.skip("localhost resolves to one address family");
	const peer = {
		open(socket: Duplex) {
			socket.write(frame(0x81, "done"));
		},
		receive() {},
	};
	const nodeAddresses = await lookup("localhost", { all: true, hints: ADDRCONFIG });
	for (const bind of [first.address, alternate.address]) {
		const actual = await session(peer, "fallback", true, bind, "localhost");
		expect(actual).toContain("close 1000 true");
		// Node's connector filters unconfigured families, even when loopback accepts them.
		const oracleHost = nodeAddresses.some((record) => record.address === bind)
			? "localhost"
			: bind;
		expect(actual).toBe(await session(peer, "fallback", false, bind, oracleHost));
	}
});
