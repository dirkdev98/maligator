import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createSecureServer } from "node:http2";
import type { Http2ServerRequest, Http2ServerResponse, Http2Session } from "node:http2";
import { connect, createServer as createTcpServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fetch-http2-ping-"));
const exec = promisify(execFile);
const credentials = {
	cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
	key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
};

const sessions = new WeakMap<Http2Session, number>();
let sessionCount = 0;
const relays: Array<{ frozen: boolean; sockets: Array<Socket> }> = [];

// A server that vanished without closing: its connections stay open and carry nothing.
function freezeRelays() {
	for (const relay of relays) relay.frozen = true;
}

const server = createSecureServer(
	credentials,
	(request: Http2ServerRequest, response: Http2ServerResponse) => {
		const session = request.stream.session!;
		if (!sessions.has(session)) sessions.set(session, ++sessionCount);
		response.end(JSON.stringify({ session: sessions.get(session), path: request.url }));
		if (request.url === "/first") setTimeout(freezeRelays, 200);
	},
);

const proxy = createTcpServer((socket) => {
	const upstream = connect((server.address() as AddressInfo).port, "127.0.0.1");
	const relay = { frozen: false, sockets: [socket, upstream] };
	relays.push(relay);
	socket.on("data", (chunk) => relay.frozen || upstream.write(chunk));
	upstream.on("data", (chunk) => relay.frozen || socket.write(chunk));
	for (const end of relay.sockets)
		end.on("error", () => relay.sockets.forEach((each) => each.destroy()));
});

const program = (base: string) => `const base = ${JSON.stringify(base)};
const first = await (await fetch(base + "/first")).json();
// Past the idle interval after which a pooled connection's peer is checked.
await new Promise((resolve) => setTimeout(resolve, 10_500));
const started = Date.now();
const second = await (await fetch(base + "/second")).json();
console.log(JSON.stringify({ first, second, waited: Date.now() - started }));
`;

const listen = (target: {
	listen(port: number, host: string, ready: () => void): unknown;
}) =>
	new Promise<void>((ready) => {
		target.listen(0, "127.0.0.1", ready);
	});

let result: {
	first: { session: number };
	second: { session: number; path: string };
	waited: number;
};

beforeAll(async () => {
	await listen(server);
	await listen(proxy);
	const fixture = path.join(outDir, "fetch-http2-ping.mjs");
	writeFileSync(
		fixture,
		program(`https://localhost:${(proxy.address() as AddressInfo).port}`),
	);
	const binary = buildNativeBinary({
		fixture,
		name: "fetch-http2-ping",
		mainFile: HOST_MAIN,
		outDir,
	});
	const invocation = resolveHarnessExecutionInvocation(binary);
	const { stdout } = await exec(invocation.executable, invocation.args, {
		encoding: "utf8",
		env: {
			...process.env,
			NODE_EXTRA_CA_CERTS: path.resolve("tests/fixtures/tls/localhost-cert.pem"),
		},
		timeout: 90_000,
	});
	result = JSON.parse(stdout) as typeof result;
}, 300_000);

afterAll(() => {
	for (const relay of relays) relay.sockets.forEach((socket) => socket.destroy());
	proxy.close();
	server.close();
	rmSync(outDir, { recursive: true, force: true });
});

describe("fetch over a pooled HTTP/2 connection whose server stopped answering", () => {
	it("moves the request to a new connection once the PING goes unanswered", () => {
		expect(result.first.session).toBeGreaterThan(0);
		expect(result.second.session).toBeGreaterThan(0);
		expect(result.second.session).not.toBe(result.first.session);
		expect(result.second.path).toBe("/second");
	});

	it("waits for the PING timeout rather than for TCP keep-alive", () => {
		expect(result.waited).toBeGreaterThanOrEqual(9_000);
		expect(result.waited).toBeLessThan(30_000);
	});
});
