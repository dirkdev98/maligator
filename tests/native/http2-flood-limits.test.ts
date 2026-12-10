import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-http2-flood-limits-"));

const DATA = 0x0;
const HEADERS = 0x1;
const RST_STREAM = 0x3;
const SETTINGS = 0x4;
const PING = 0x6;
const GOAWAY = 0x7;
const CONTINUATION = 0x9;
const END_STREAM = 0x1;
const END_HEADERS = 0x4;
const CANCEL = 0x8;
const REFUSED_STREAM = 0x7;
const ENHANCE_YOUR_CALM = 0xb;

const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1");

interface Frame {
	type: number;
	flags: number;
	stream: number;
	payload: Buffer;
}

function frame(
	type: number,
	flags: number,
	stream: number,
	payload: Buffer = Buffer.alloc(0),
): Buffer {
	const header = Buffer.alloc(9);
	header.writeUIntBE(payload.length, 0, 3);
	header[3] = type;
	header[4] = flags;
	header.writeUInt32BE(stream, 5);
	return Buffer.concat([header, payload]);
}

function u32(value: number): Buffer {
	const bytes = Buffer.alloc(4);
	bytes.writeUInt32BE(value);
	return bytes;
}

/** GET with `path`, as literals that leave the HPACK dynamic table alone. */
function requestBlock(target: string): Buffer {
	return Buffer.concat([
		Buffer.from([0x82, 0x86, 0x04, target.length]),
		Buffer.from(target, "latin1"),
		Buffer.from([0x01, 0x01, 0x78]),
	]);
}

function parseFrames(bytes: Buffer): Array<Frame> {
	const frames: Array<Frame> = [];
	let offset = 0;
	while (bytes.length - offset >= 9) {
		const length = bytes.readUIntBE(offset, 3);
		if (bytes.length - offset - 9 < length) break;
		frames.push({
			type: bytes[offset + 3]!,
			flags: bytes[offset + 4]!,
			stream: bytes.readUInt32BE(offset + 5) & 0x7fffffff,
			payload: bytes.subarray(offset + 9, offset + 9 + length),
		});
		offset += 9 + length;
	}
	return frames;
}

/**
 * Speak raw HTTP/2 to `port`: the preface, an empty SETTINGS and `attack`, which is never
 * acknowledged. Collects the server's frames until it closes or goes quiet.
 */
function exchange(
	port: number,
	attack: Buffer | ((write: (bytes: Buffer) => Promise<boolean>) => Promise<void>),
	quietMs = 500,
): Promise<{ frames: Array<Frame>; closed: boolean }> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1");
		const chunks: Array<Buffer> = [];
		let closed = false;
		let quiet: NodeJS.Timeout | undefined;
		const settle = () => {
			clearTimeout(quiet);
			socket.destroy();
			resolve({ frames: parseFrames(Buffer.concat(chunks)), closed });
		};
		const listen = () => {
			socket.on("data", (chunk: Buffer) => {
				chunks.push(chunk);
				clearTimeout(quiet);
				quiet = setTimeout(settle, quietMs);
			});
			quiet = setTimeout(settle, quietMs);
		};
		socket.on("error", () => undefined);
		socket.on("close", () => {
			closed = true;
			settle();
		});
		socket.on("connect", () => {
			socket.write(Buffer.concat([PREFACE, frame(SETTINGS, 0, 0)]));
			if (Buffer.isBuffer(attack)) {
				socket.write(attack);
				listen();
				return;
			}
			// A peer that never reads: the server's answers back up behind it.
			socket.pause();
			const write = (bytes: Buffer) =>
				new Promise<boolean>((done) => {
					if (socket.destroyed) done(false);
					else if (socket.write(bytes)) done(true);
					else {
						socket.once("drain", () => done(true));
						socket.once("close", () => done(false));
					}
				});
			void attack(write).then(() => {
				listen();
				socket.resume();
			});
		});
	});
}

function goawayCode(frames: Array<Frame>): number | undefined {
	return frames.find((f) => f.type === GOAWAY)?.payload.readUInt32BE(4);
}

function resetCode(frames: Array<Frame>, stream: number): number | undefined {
	return frames
		.find((f) => f.type === RST_STREAM && f.stream === stream)
		?.payload.readUInt32BE(0);
}

function answered(frames: Array<Frame>, stream: number): boolean {
	return frames.some((f) => f.type === HEADERS && f.stream === stream);
}

describe("node:http2 server flood limits", () => {
	let child: ChildProcess;
	let open: number;
	let limited: number;
	beforeAll(async () => {
		const bin = buildNativeBinary({
			fixture: "tests/local/http2-flood-limits.mjs",
			name: "http2-flood-limits",
			mainFile: HOST_MAIN,
			outDir,
		});
		const invocation = resolveHarnessExecutionInvocation(bin);
		child = spawn(invocation.executable, invocation.args, {
			stdio: ["ignore", "pipe", "inherit"],
		});
		[open, limited] = await new Promise<[number, number]>((resolve, reject) => {
			let output = "";
			child.stdout!.on("data", (chunk: Buffer) => {
				output += chunk.toString();
				const match = /PORTS (\d+) (\d+)/.exec(output);
				if (match !== null) resolve([Number(match[1]), Number(match[2])]);
			});
			child.once("exit", (code) => reject(new Error(`fixture exited with ${code}`)));
		});
	});
	afterAll(() => {
		child.kill("SIGKILL");
		rmSync(outDir, { recursive: true, force: true });
	});

	it("fails a session that resets streams faster than nghttp2's rate limit", async () => {
		const flood: Array<Buffer> = [];
		for (let i = 0; i < 1100; i++) {
			const id = 1 + 2 * i;
			flood.push(
				frame(HEADERS, END_STREAM | END_HEADERS, id, requestBlock("/")),
				frame(RST_STREAM, 0, id, u32(CANCEL)),
			);
		}
		const { frames, closed } = await exchange(open, Buffer.concat(flood));
		expect(goawayCode(frames)).toBe(ENHANCE_YOUR_CALM);
		expect(closed).toBe(true);
	});

	it("fails a header block held open by more than eight CONTINUATION frames", async () => {
		const block = requestBlock("/ok");
		const split = (continuations: number) =>
			Buffer.concat([
				frame(HEADERS, END_STREAM, 1, block.subarray(0, 1)),
				...Array.from({ length: continuations - 1 }, () => frame(CONTINUATION, 0, 1)),
				frame(CONTINUATION, END_HEADERS, 1, block.subarray(1)),
			]);
		expect(answered((await exchange(open, split(8))).frames, 1)).toBe(true);
		expect(goawayCode((await exchange(open, split(9))).frames)).toBe(ENHANCE_YOUR_CALM);
	});

	it("fails a SETTINGS frame with more entries than Node's maxSettings", async () => {
		const entries = (count: number) =>
			frame(
				SETTINGS,
				0,
				0,
				Buffer.concat(
					Array.from({ length: count }, () => Buffer.from([0, 1, 0, 0, 16, 0])),
				),
			);
		expect(goawayCode((await exchange(open, entries(32))).frames)).toBeUndefined();
		expect(goawayCode((await exchange(open, entries(33))).frames)).toBe(
			ENHANCE_YOUR_CALM,
		);
	});

	it("fails a session that floods empty DATA frames", async () => {
		const flood = Buffer.concat([
			frame(HEADERS, END_HEADERS, 1, requestBlock("/")),
			...Array.from({ length: 1001 }, () => frame(DATA, 0, 1)),
		]);
		expect(goawayCode((await exchange(open, flood)).frames)).toBe(ENHANCE_YOUR_CALM);
	});

	it("closes a peer that demands PING acknowledgements it never reads", async () => {
		const pings = Buffer.concat(
			Array.from({ length: 4096 }, () => frame(PING, 0, 0, Buffer.alloc(8))),
		);
		let accepted = true;
		const { closed } = await exchange(open, async (write) => {
			for (let i = 0; i < 400 && accepted; i++) accepted = await write(pings);
		});
		expect(closed).toBe(true);
		const { frames } = await exchange(
			open,
			frame(HEADERS, END_STREAM | END_HEADERS, 1, requestBlock("/ok")),
		);
		expect(answered(frames, 1)).toBe(true);
	});

	it("refuses streams past the advertised limit before the client acknowledges it", async () => {
		const streams = Buffer.concat(
			[1, 3, 5].map((id) => frame(HEADERS, END_HEADERS, id, requestBlock("/"))),
		);
		const { frames } = await exchange(limited, streams);
		expect(resetCode(frames, 5)).toBe(REFUSED_STREAM);
		expect(goawayCode(frames)).toBeUndefined();
	});

	it("caps streams an unlimited server holds and fails a client that keeps opening them", async () => {
		const streams = Buffer.concat(
			Array.from({ length: 1101 }, (_, i) =>
				frame(HEADERS, END_HEADERS, 1 + 2 * i, requestBlock("/")),
			),
		);
		const { frames } = await exchange(open, streams, 1500);
		expect(resetCode(frames, 1 + 2 * 999)).toBeUndefined();
		expect(resetCode(frames, 1 + 2 * 1000)).toBe(REFUSED_STREAM);
		expect(goawayCode(frames)).toBe(ENHANCE_YOUR_CALM);
	});
});
