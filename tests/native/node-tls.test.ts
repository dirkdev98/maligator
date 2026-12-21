import { execFile } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:tls";
import type { TLSSocket } from "node:tls";
import { beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-tls-"));
const ca = readFileSync("tests/fixtures/tls/localhost-cert.pem", "utf8");
const certificate = readFileSync("tests/fixtures/tls/localhost-server-cert.pem", "utf8");
const key = readFileSync("tests/fixtures/tls/localhost-server-key.pem", "utf8");

async function run(
	binary: string,
	insecure: boolean,
	stress: boolean,
	args: Array<string> = [],
	mode = "wrapped",
	bufferCa = false,
): Promise<string> {
	const server = createServer({ cert: certificate, key }, (socket: TLSSocket) => {
		if (mode === "early-end") socket.once("end", () => socket.end());
		socket.on("data", (chunk: Buffer) => {
			if (chunk.toString("utf8") !== "ping")
				socket.destroy(new Error("unexpected request"));
			else socket.end("pong");
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string")
		throw new Error("missing TLS port");
	try {
		const invocation = resolveHarnessExecutionInvocation(binary);
		return await new Promise<string>((resolve, reject) => {
			execFile(
				invocation.executable,
				[...invocation.args, ...args],
				{
					encoding: "utf8",
					env: {
						...process.env,
						...(stress ? STRESS_ENV : {}),
						TLS_CA: insecure ? "" : ca,
						TLS_CA_BUFFER: bufferCa ? "1" : "0",
						TLS_INSECURE: insecure ? "1" : "0",
						TLS_PORT: String(address.port),
						TLS_MODE: mode,
					},
					timeout: 20_000,
				},
				(error, stdout, stderr) => {
					if (error) {
						reject(
							new Error(
								`${error.message} code=${String(error.code)} signal=${String(error.signal)}\n${stdout}\n${stderr}`,
							),
						);
					} else resolve(stdout);
				},
			);
		});
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	}
}

describe("node:tls socket wrapping", () => {
	let binaries: Array<string>;

	beforeAll(() => {
		binaries = [true, false].map((compiled) =>
			buildNativeBinary({
				fixture: "tests/local/node-tls-socket.cjs",
				name: compiled ? "node-tls-compiled" : "node-tls-interpreted",
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			}),
		);
	}, 600_000);

	it("wraps an existing socket with verified and insecure TLS", async () => {
		expect(
			await run(process.execPath, false, false, ["tests/local/node-tls-socket.cjs"]),
		).toContain("NODE TLS PASS");
		for (const binary of binaries) {
			expect(await run(binary, true, false)).toContain("NODE TLS PASS");
			expect(await run(binary, false, false)).toContain("NODE TLS PASS");
		}
	});

	it("verifies a wrapped socket with a CA Buffer view under GC stress", async () => {
		expect(
			await run(
				process.execPath,
				false,
				false,
				["tests/local/node-tls-socket.cjs"],
				"wrapped",
				true,
			),
		).toContain("NODE TLS PASS");
		for (const binary of binaries) {
			expect(await run(binary, false, true, [], "wrapped", true)).toContain(
				"NODE TLS PASS",
			);
		}
	});
	it.each([
		["configured-host", "NODE TLS PASS"],
		["reject-configured-host", "NODE TLS HOST REJECTED"],
	])(
		"uses the configured verification name on a wrapped socket (%s)",
		async (mode, expected) => {
			expect(
				await run(
					process.execPath,
					false,
					false,
					["tests/local/node-tls-socket.cjs"],
					mode,
				),
			).toContain(expected);
			for (const binary of binaries) {
				expect(await run(binary, false, false, [], mode)).toContain(expected);
			}
		},
	);
	it.each([
		["queued", "encrypts writes queued before the handshake"],
		["retry", "retries resolved addresses with a fresh TLS session"],
		["early-end", "finishes the handshake before an empty early end"],
		["cancel", "cancels while DNS is pending"],
	])("%s: %s", async (mode) => {
		expect(
			await run(
				process.execPath,
				false,
				false,
				["tests/local/node-tls-socket.cjs"],
				mode,
			),
		).toContain("NODE TLS PASS");
		for (const binary of binaries) {
			expect(await run(binary, false, true, [], mode)).toContain("NODE TLS PASS");
		}
	});
});
