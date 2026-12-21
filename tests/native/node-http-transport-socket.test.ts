import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-transport-socket.cjs";
const directory = mkdtempSync(join(tmpdir(), "mal-transport-"));
const exec = promisify(execFile);
const binaries: Array<string> = [];
const serve: RequestListener = (req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		res.setHeader("x-received", req.socket.bytesRead);
		res.end(req.url === "/proxy" ? req.headers["x-origin"] : body);
	});
};
const servers = [
	createServer(serve),
	createSecureServer(
		{
			key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
			cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
		},
		serve,
	),
];
beforeAll(async () => {
	for (const compiled of [true, false]) {
		binaries.push(
			buildNativeBinary({
				fixture,
				outDir: directory,
				mainFile: HOST_MAIN,
				compiled,
				evalEnabled: false,
				realmsEnabled: false,
				intlEnabled: false,
				temporalEnabled: false,
				name: compiled ? "compiled" : "interpreted",
			}),
		);
	}
	for (const server of servers) {
		await new Promise<void>((ready, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", ready);
		});
	}
});
afterAll(async () => {
	for (const server of servers) {
		server.closeAllConnections();
		await new Promise<void>((done) => {
			server.close(() => done());
		});
	}
	rmSync(directory, { recursive: true, force: true });
});
it.each([
	["observes wire bytes and counters over reused connections", "transport", "pass"],
	[
		"delivers raw bytes before the response to a once listener on a reused socket",
		"onceOnReuse",
		"pass",
	],
	["routes a request through Agent admission and creation overrides", "proxy", "pass"],
	["propagates the error from a destroyed request socket", "destroy", "error\nclose"],
	["exits with an unreferenced client", "client", "idle"],
	["keeps a referenced client alive", "clientRef", "idle\nreferenced"],
	["exits with an unreferenced listener and accepted socket", "peer", "idle"],
	["keeps a referenced accepted socket alive", "peerRef", "idle\nreferenced"],
	["exits with a free Agent connection", "pool", "idle"],
	["keeps an explicitly referenced free connection alive", "poolRef", "idle\nreferenced"],
	["unrefs a connection supplied to an Agent pool", "suppliedPool", "idle"],
	[
		"exits with an unreferenced request socket and its inactivity timer",
		"active",
		"idle",
	],
	["keeps a referenced request socket alive", "activeRef", "idle\nreferenced"],
])("%s", async (_behavior, mode, expected) => {
	for (const [index, server] of servers.entries()) {
		if (index === 1 && mode === "proxy") continue;
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing port");
		const env = {
			...process.env,
			SOCKET_PORT: String(address.port),
			SOCKET_TLS: String(index),
			SOCKET_MODE: mode,
			NODE_EXTRA_CA_CERTS: resolve("tests/fixtures/tls/localhost-cert.pem"),
		};
		const oracle = await exec(process.execPath, [fixture], { env, timeout: 5000 });
		expect(oracle.stdout.trim()).toBe(expected);
		for (const binary of binaries) {
			for (const stress of [{}, STRESS_ENV]) {
				const invocation = resolveHarnessExecutionInvocation(binary);
				const actual = await exec(invocation.executable, invocation.args, {
					env: { ...env, ...stress },
					timeout: 8000,
				});
				expect(actual.stdout).toBe(oracle.stdout);
			}
		}
	}
});
