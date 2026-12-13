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
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/http2-flood-limits.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-http2-flood-limits-"));

const HEADERS = 0x1;
const RST_STREAM = 0x3;
const SETTINGS = 0x4;
const GOAWAY = 0x7;
const END_STREAM = 0x1;
const END_HEADERS = 0x4;
const PRIORITY = 0x20;
const PROTOCOL_ERROR = 0x1;
const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1");

function frame(type: number, flags: number, stream: number, payload: Buffer): Buffer {
	const header = Buffer.alloc(9);
	header.writeUIntBE(payload.length, 0, 3);
	header[3] = type;
	header[4] = flags;
	header.writeUInt32BE(stream, 5);
	return Buffer.concat([header, payload]);
}

function request(target: string, extra: Buffer): Buffer {
	return Buffer.concat([
		Buffer.from([0x82, 0x86, 0x04, target.length]),
		Buffer.from(target, "latin1"),
		Buffer.from([0x01, 0x01, 0x78]),
		extra,
	]);
}

/** Writes `bytes` after the preface and collects the server's frames until it goes quiet. */
function exchange(
	port: number,
	bytes: Buffer,
): Promise<Array<{ type: number; stream: number; payload: Buffer }>> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1");
		const chunks: Array<Buffer> = [];
		let quiet: NodeJS.Timeout | undefined;
		const settle = () => {
			clearTimeout(quiet);
			socket.destroy();
			const all = Buffer.concat(chunks);
			const frames = [];
			for (let offset = 0; all.length - offset >= 9;) {
				const length = all.readUIntBE(offset, 3);
				frames.push({
					type: all[offset + 3]!,
					stream: all.readUInt32BE(offset + 5) & 0x7fffffff,
					payload: all.subarray(offset + 9, offset + 9 + length),
				});
				offset += 9 + length;
			}
			resolve(frames);
		};
		socket.on("error", () => undefined);
		socket.on("close", settle);
		socket.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			clearTimeout(quiet);
			quiet = setTimeout(settle, 500);
		});
		socket.on("connect", () =>
			socket.write(
				Buffer.concat([PREFACE, frame(SETTINGS, 0, 0, Buffer.alloc(0)), bytes]),
			),
		);
	});
}

describe("node:http2 against hostile peers", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "http2-flood-limits",
			mainFile: HOST_MAIN,
			outDir,
		});
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("bounds floods and applies the session limit options as Node does", () => {
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(binary, { timeoutMs: 60000 })).toBe(expected);
	});

	// Node fails the whole connection here, which RFC 9113 allows; a stream error keeps the
	// other streams, and only works if the block still updates the dynamic table.
	it("decodes a self-dependent HEADERS block before resetting its stream", async () => {
		const invocation = resolveHarnessExecutionInvocation(binary);
		const server: ChildProcess = spawn(
			invocation.executable,
			[...invocation.args, "serve"],
			{
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		try {
			const port = await new Promise<number>((resolve, reject) => {
				let output = "";
				server.stdout!.on("data", (chunk: Buffer) => {
					output += chunk.toString();
					const match = /PORT (\d+)/.exec(output);
					if (match !== null) resolve(Number(match[1]));
				});
				server.once("exit", (code) => reject(new Error(`fixture exited with ${code}`)));
			});
			const dependsOnItself = Buffer.concat([
				Buffer.from([0, 0, 0, 1]),
				Buffer.from([15]),
			]);
			// Stream 1 adds `x-a: 1` to the table; stream 3 refers to it as index 62.
			const addsEntry = Buffer.from([0x40, 3, 0x78, 0x2d, 0x61, 1, 0x31]);
			const frames = await exchange(
				port,
				Buffer.concat([
					frame(
						HEADERS,
						END_STREAM | END_HEADERS | PRIORITY,
						1,
						Buffer.concat([dependsOnItself, request("/", addsEntry)]),
					),
					frame(
						HEADERS,
						END_STREAM | END_HEADERS,
						3,
						request("/ok", Buffer.from([0xbe])),
					),
				]),
			);
			const reset = frames.find((f) => f.type === RST_STREAM && f.stream === 1);
			expect(reset?.payload.readUInt32BE(0)).toBe(PROTOCOL_ERROR);
			expect(frames.some((f) => f.type === HEADERS && f.stream === 3)).toBe(true);
			expect(frames.some((f) => f.type === GOAWAY)).toBe(false);
		} finally {
			server.kill("SIGKILL");
		}
	});
});
