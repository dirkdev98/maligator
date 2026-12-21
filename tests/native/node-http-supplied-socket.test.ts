import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect } from "node:net";
import type { Server, Socket } from "node:net";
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

const fixture = "tests/local/node-http-supplied-socket.cjs";
const directory = mkdtempSync(join(tmpdir(), "mal-http-stream-"));
const exec = promisify(execFile);
const binaries: Array<string> = [];
const sockets = new Set<Socket>();
const serve: RequestListener = (req, res) => {
	if (req.url === "/truncate") {
		res.setHeader("Content-Length", 8);
		res.write("half");
		req.resume();
		req.once("end", () => req.socket.end());
		return;
	}
	if (req.url === "/large-header") {
		res.setHeader("x-info", "a".repeat(256));
		res.end();
		return;
	}
	if (req.url === "/early") {
		req.once("data", () => {
			res.writeHead(202);
			res.end();
		});
		return;
	}
	if (req.url === "/close") {
		req.socket.destroy();
		return;
	}
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => res.end(`${req.headers.host} ${req.url} ${body}`));
};
const origin = createServer(serve);
const secure = createSecureServer(
	{
		cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
		key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
	},
	serve,
);
const proxy = createServer();
function port(server: Server) {
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	return address.port;
}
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
	for (const server of [origin, secure, proxy]) {
		server.on("connection", (peer) => {
			sockets.add(peer);
			peer.once("close", () => sockets.delete(peer));
		});
		await new Promise<void>((ready, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", ready);
		});
	}
	proxy.on("connect", (req, client, head) => {
		if (req.url !== "origin.example:80" && req.url !== "origin.example:443") {
			client.destroy();
			return;
		}
		const upstream = connect(
			port(req.url.endsWith(":443") ? secure : origin),
			"127.0.0.1",
			() => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length) upstream.write(head);
				upstream.pipe(client).pipe(upstream);
			},
		);
		client.on("close", () => upstream.destroy());
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
	});
});
afterAll(async () => {
	for (const peer of sockets) peer.destroy();
	await Promise.all(
		[origin, secure, proxy].map(
			(server) =>
				new Promise<void>((done) => {
					server.close(() => done());
				}),
		),
	);
	rmSync(directory, { recursive: true, force: true });
});
it.each([
	["reuses the TCP socket returned by an Agent override", "tcp"],
	["queues writes during the handshake and reuses a supplied TLS socket", "tlsPool"],
	["sends HTTPS through the TLS socket passed to a request factory callback", "secure"],
	["waits for the Agent to establish a CONNECT tunnel before writing HTTP", "tunnel"],
	["sends the absolute request target prepared by a forward proxy Agent", "forward"],
	["uses the tunneled socket assigned by a custom addRequest", "onSocket"],
	[
		"waits for TLS over a CONNECT tunnel before assigning the request socket",
		"tlsTunnel",
	],
	["frames requests and parses split chunked responses over a Duplex", "duplex"],
	["propagates factory errors in request and Agent event order", "factoryError"],
	["reports a supplied socket hang-up before request close", "closed"],
	["enforces the request header budget on supplied sockets", "headerLimit"],
	["reads a supplied socket response before the upload ends", "early"],
	["forwards a destroy error to the supplied socket and request", "socketError"],
	[
		"aborts an incomplete response before closing the request and supplied socket",
		"truncated",
	],
])("%s", async (_behavior, scenario) => {
	const env = {
		...process.env,
		SOCKET_CASE: scenario,
		ORIGIN_PORT: String(
			port(scenario === "secure" || scenario === "tlsPool" ? secure : origin),
		),
		PROXY_PORT: String(port(proxy)),
		NODE_EXTRA_CA_CERTS: resolve("tests/fixtures/tls/localhost-cert.pem"),
	};
	const oracle = await exec(process.execPath, [fixture], { env, timeout: 8000 });
	expect(oracle.stdout).toBe("PASS\n");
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
});
