import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { Socket } from "node:net";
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

const directory = mkdtempSync(join(tmpdir(), "mal-http-agent-"));
const fixture = "tests/local/node-http-agent.cjs";
const exec = promisify(execFile);
const binaries: Array<string> = [];
beforeAll(() => {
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
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const behaviors = [
	["fetchPool", "keeps fetch connections independent when an Agent is destroyed"],
	["isolation", "isolates active and idle connections by Agent"],
	["connecting", "publishes the assigned socket before connecting or writing headers"],
	["queue", "hands a socket to a pending request only after consumption"],
	["schedule", "selects idle sockets in configured FIFO or LIFO order"],
	["totalLimit", "queues another origin when the Agent reaches its total limit"],
	["freeLimit", "retains only the allowed number of idle sockets for a name"],
	["globals", "uses the current global Agent and its mutable pooling configuration"],
	["activeTimeout", "lets a request finish after its Agent emits a timeout"],
	["idleTimeout", "closes idle sockets at the Agent deadline"],
	["names", "keys sockets by local endpoint, family and TLS policy"],
	["numericName", "lists an idle socket under a name that reads as an index"],
] as const;
it.each(behaviors)("%s %s", async (scenario) => {
	for (const secure of [false, true]) {
		const peers = new WeakMap<Socket, number>();
		let connections = 0;
		const serve = (req: IncomingMessage, res: ServerResponse) => {
			if (!peers.has(req.socket)) peers.set(req.socket, ++connections);
			const body = String(peers.get(req.socket));
			if (req.url === "/slow") setTimeout(() => res.end(body), 200);
			else res.end(body);
		};
		const server = secure
			? createSecureServer(
					{
						cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
						key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
					},
					serve,
				)
			: createServer(serve);
		await new Promise<void>((ready, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", ready);
		});
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing port");
			const env = {
				...process.env,
				AGENT_CASE: scenario,
				AGENT_TLS: secure ? "1" : "0",
				AGENT_PORT: String(address.port),
				NODE_EXTRA_CA_CERTS: resolve("tests/fixtures/tls/localhost-cert.pem"),
			};
			const oracle = await exec(process.execPath, [fixture], { env, timeout: 10000 });
			expect(oracle.stdout).toContain("PASS");
			for (const binary of binaries) {
				for (const stress of [{}, STRESS_ENV]) {
					const invocation = resolveHarnessExecutionInvocation(binary);
					const actual = await exec(invocation.executable, invocation.args, {
						env: { ...env, ...stress },
						timeout: 15000,
					});
					expect(actual.stdout).toBe(oracle.stdout);
				}
			}
		} finally {
			server.closeAllConnections();
			await new Promise<void>((done) => {
				server.close(() => done());
			});
		}
	}
});
