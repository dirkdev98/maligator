import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import type { Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-accept-exhaustion-"));
const DESCRIPTOR_LIMIT = 64;
const IDLE_CONNECTIONS = 100;

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

function exchange(port: number, request: string): Promise<string> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1", () => socket.write(request));
		let received = "";
		const timer = setTimeout(() => socket.destroy(), 1500);
		socket.on("data", (chunk: Buffer) => (received += chunk.toString("latin1")));
		socket.on("error", () => undefined);
		socket.on("close", () => {
			clearTimeout(timer);
			resolve(received);
		});
	});
}

/** Retry until the listener accepts again: its backoff is at most a second. */
async function eventually(port: number, request: string): Promise<string> {
	const deadline = Date.now() + 5000;
	for (;;) {
		const received = await exchange(port, request);
		if (received !== "" || Date.now() > deadline) return received;
	}
}

const cpuRequest = "GET /cpu HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
function cpuMicros(response: string): number {
	const boundary = response.indexOf("\r\n\r\n");
	expect(boundary, response).toBeGreaterThan(0);
	expect(response.slice(0, boundary), response).toMatch(/^HTTP\/1\.[01] 200\b/);
	const body = response.slice(boundary + 4).trim();
	expect(body, response).toMatch(/^\d+$/);
	const sample = Number(body);
	expect(Number.isFinite(sample), response).toBe(true);
	return sample;
}

describe("listeners out of descriptors", () => {
	let bin: string;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture: "tests/local/accept-exhaustion.mjs",
			name: "accept-exhaustion",
			mainFile: HOST_MAIN,
			outDir,
		});
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	// Linux leaves a connection queued when accept() finds no free descriptor, so a
	// listener that is polled again at once spins a core until descriptors return.
	it("back off instead of spinning while accept() lacks descriptors", async () => {
		const invocation = resolveHarnessExecutionInvocation(bin);
		const child = spawn(
			"/bin/sh",
			[
				"-c",
				`ulimit -n ${DESCRIPTOR_LIMIT} && exec "$0" "$@"`,
				invocation.executable,
				...invocation.args,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		const sockets: Array<Socket> = [];
		try {
			const [httpPort, echoPort] = await new Promise<[number, number]>(
				(resolve, reject) => {
					let output = "";
					child.stdout.on("data", (chunk: Buffer) => {
						output += chunk.toString();
						const match = /PORTS (\d+) (\d+)/.exec(output);
						if (match !== null) resolve([Number(match[1]), Number(match[2])]);
					});
					child.once("exit", (code) => reject(new Error(`fixture exited with ${code}`)));
				},
			);
			const before = cpuMicros(await exchange(httpPort, cpuRequest));
			const started = performance.now();
			for (let i = 0; i < IDLE_CONNECTIONS; i++) {
				for (const port of [httpPort, echoPort]) {
					const socket = connect(port, "127.0.0.1");
					socket.on("error", () => undefined);
					sockets.push(socket);
				}
			}
			await sleep(1000);
			for (const socket of sockets) socket.destroy();

			const after = cpuMicros(await eventually(httpPort, cpuRequest));
			const elapsedMs = performance.now() - started;
			const cpuMs = (after - before) / 1000;
			expect(cpuMs).toBeGreaterThanOrEqual(0);
			expect(cpuMs).toBeLessThan(elapsedMs * 0.4);
			expect(await eventually(echoPort, "ping")).toBe("ping");
		} finally {
			for (const socket of sockets) socket.destroy();
			child.kill("SIGKILL");
		}
	});
});
