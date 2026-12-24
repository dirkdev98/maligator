import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-handoff-endings.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-handoff-endings-"));
const exec = promisify(execFile);
const held = new Set<Duplex>();
const holders: Array<Server> = [];
let pair: { compiled: string; interpreted: string };

beforeAll(async () => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-handoff-endings",
		mainFile: HOST_MAIN,
		outDir,
	});
	const credentials = {
		cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
		key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
	};
	for (const server of [createHttpServer(), createHttpsServer(credentials)]) {
		const hold = (socket: Duplex, grant: string) => {
			held.add(socket);
			socket.on("error", () => {});
			socket.write(grant);
		};
		server.on("connect", (_, socket) => hold(socket, "HTTP/1.1 200 OK\r\n\r\n"));
		server.on("upgrade", (_, socket) =>
			hold(
				socket,
				"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lines\r\n\r\n",
			),
		);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		holders.push(server);
	}
});
afterAll(() => {
	for (const socket of held) socket.destroy();
	for (const server of holders) server.close();
	rmSync(outDir, { recursive: true, force: true });
});

const variants = ["upgrade", "connect"].flatMap((kind) =>
	["0", "1"].map((secure) => ({ kind, secure })),
);

it.each([
	["tunnel", "ends a proxy once both sockets of its tunnel closed"],
	["clientDestroys", "ends after the client destroys its socket"],
	["clientEnds", "leaves a half-open socket to the listener only where Node does"],
	["refused", "survives a client that resets the connection it was refused on"],
	["unreferenced", "keeps an earlier unref() of the client's socket"],
	["counters", "goes on counting bytes from what the connection carried before"],
])("%s %s", async (scenario) => {
	await Promise.all(
		variants.map(async ({ kind, secure }) => {
			const env = {
				...process.env,
				HTTP_CASE: scenario,
				HTTP_KIND: kind,
				HTTP_TLS: secure,
				HTTP_PORT: String((holders[Number(secure)]!.address() as AddressInfo).port),
			};
			const run = async (file: string, args: ReadonlyArray<string>, extra = {}) =>
				(await exec(file, args, { env: { ...env, ...extra }, timeout: 60_000 })).stdout;
			const native = (binary: string, extra = {}) => {
				const { executable, args } = resolveHarnessExecutionInvocation(binary);
				return run(executable, args, extra);
			};
			const expected = await run(process.execPath, [fixture]);
			const label = `${kind} tls=${secure}`;
			expect(expected, label).not.toContain("still alive");
			expect(await native(pair.compiled), label).toBe(expected);
			expect(await native(pair.interpreted), label).toBe(expected);
			expect(await native(pair.compiled, STRESS_ENV), label).toBe(expected);
		}),
	);
});
