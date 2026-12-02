import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createTLSServer } from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, STRESS_ENV } from "../../src/test-harness.ts";

const directory = mkdtempSync(join(tmpdir(), "mal-http-raw-"));
const fixture = "tests/local/node-http-raw-socket.cjs";
const exec = promisify(execFile);
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		outDir: directory,
		mainFile: HOST_MAIN,
		name: "raw",
		evalEnabled: false,
		realmsEnabled: false,
		intlEnabled: false,
		temporalEnabled: false,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

async function exchange(mode: string, command: string, tls: boolean, stress = {}) {
	const pooled = mode === "release" || mode === "idle";
	const response = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
	const peers = new Set<Socket>();
	const chunks: Array<Buffer> = [];
	let paused: Socket | undefined;
	const accept = (peer: Socket) => {
		peers.add(peer);
		peer.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			if (!pooled) {
				if (Buffer.concat(chunks).toString().endsWith("POST\n")) peer.end(response);
				return;
			}
			if (!paused) {
				if (Buffer.concat(chunks).includes("\r\n\r\n")) {
					paused = peer;
					peer.pause();
					peer.write(response);
				}
			} else if (
				chunk.includes(13) &&
				Buffer.concat(chunks).toString().endsWith("\r\n\r\n")
			) {
				peer.end(response);
			}
		});
	};
	const server = tls
		? createTLSServer(
				{
					cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
					key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
				},
				accept,
			)
		: createServer(accept);
	await new Promise<void>((ready) => {
		server.listen(0, "127.0.0.1", ready);
	});
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing port");
		const child = exec(command, command === process.execPath ? [fixture] : [], {
			env: {
				...process.env,
				...stress,
				RAW_MODE: mode,
				RAW_TLS: tls ? "1" : "0",
				NODE_EXTRA_CA_CERTS: resolve("tests/fixtures/tls/localhost-cert.pem"),
				RAW_PORT: String(address.port),
			},
			timeout: 10000,
		});
		child.child.stdout?.on("data", (data: Buffer) => {
			if (data.toString().includes("free")) paused?.resume();
		});
		const result = await child;
		const wire = Buffer.concat(chunks).toString("ascii");
		if (!pooled) {
			expect(wire).toMatch(
				mode === "fixed"
					? /^PRE\nPOST \/ HTTP\/1\.1\r\n/
					: /^PRE\nMID\nPOST \/ HTTP\/1\.1\r\n/,
			);
			expect(wire.split("\r\n\r\n").slice(1).join("\r\n\r\n")).toBe(
				mode === "fixed" ? "AMID\nBPOST\n" : "2\r\nAB\r\n0\r\n\r\nPOST\n",
			);
		} else {
			const body = wire.slice(
				wire.indexOf("\r\n\r\n") + 4,
				wire.indexOf("GET / HTTP/1.1"),
			);
			expect(body.length).toBe(8 * 1024 * 1024);
			expect(/^a+$/.test(body)).toBe(true);
		}
		return result.stdout.trim();
	} finally {
		for (const peer of peers) peer.destroy();
		await new Promise<void>((done) => {
			server.close(() => done());
		});
	}
}

it.each([
	["orders raw writes with request headers and chunk frames", "order"],
	["orders socket writes between fixed-length body bytes", "fixed"],
	["orders a free socket’s raw write ahead of its next request", "idle"],
	["drains a pending socket write before the next pooled request's bytes", "release"],
])("%s", async (_behavior, mode) => {
	for (const tls of [false, true]) {
		const oracle = await exchange(mode, process.execPath, tls);
		for (const stress of [{}, STRESS_ENV])
			expect(await exchange(mode, binary, tls, stress)).toBe(oracle);
	}
});
