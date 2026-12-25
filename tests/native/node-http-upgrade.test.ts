import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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

const directory = mkdtempSync(join(tmpdir(), "mal-http-upgrade-"));
const fixture = "tests/local/node-http-upgrade.cjs";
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

/** Collecting at every allocation says nothing more about these, and takes minutes. */
const BULK = new Set(["serverBulk", "clientBulk"]);
const variants = ["upgrade", "connect"].flatMap((kind) =>
	["0", "1"].map((secure) => ({ kind, secure })),
);

const environment = (scenario: string, kind: string, secure: string) => ({
	...process.env,
	HTTP_CASE: scenario,
	HTTP_KIND: kind,
	HTTP_TLS: secure,
	HTTP_NODE: process.execPath,
	HTTP_PEER: resolve("tests/local/node-http-upgrade-peer.cjs"),
	NODE_EXTRA_CA_CERTS: resolve("tests/fixtures/tls/localhost-cert.pem"),
});

async function run(binary: string, env: NodeJS.ProcessEnv) {
	const { executable, args } = resolveHarnessExecutionInvocation(binary);
	return (await exec(executable, args, { env, timeout: 60_000 })).stdout;
}

const behaviors = [
	["serverSplit", "gives a listener every byte after the head, wherever packets split"],
	["serverBody", "keeps a request body with the request and hands over what follows"],
	["serverChunkedBody", "ends a chunked request body before the socket's first byte"],
	["serverCutOff", "reports a client that leaves during the body to its socket alone"],
	["serverUnheard", "answers an unheard upgrade and closes an unheard CONNECT"],
	["serverDeclined", "asks shouldUpgradeCallback which requests change protocol"],
	["serverThrows", "leaves the socket open when the listener throws"],
	["serverSocket", "gives the listener req.socket itself as an ordinary socket"],
	["serverClose", "leaves transferred sockets alone when the server closes"],
	["serverHalfClose", "half closes a transferred socket from either side"],
	["serverBulk", "carries large transfers both ways under backpressure"],
	["clientSplit", "gives a client listener every byte after the head"],
	["clientSocket", "gives the client listener req.socket itself as an ordinary socket"],
	[
		"clientGivenUp",
		"keeps the socket when the listener gives up a request that was sent",
	],
	["clientLateWrite", "reports a request write after the connection was handed over"],
	["clientUnheard", "closes the connection when the client does not listen"],
	["clientRefused", "reports a refusal as Node does for each method"],
	["clientThrows", "leaves the client socket open when the listener throws"],
	["clientQueue", "starts the next queued request once a connection leaves the agent"],
	["clientSupplied", "returns the caller's own connection with its unread bytes"],
	["clientHalfClose", "half closes a client socket from either side"],
	["clientBulk", "carries large client transfers both ways under backpressure"],
] as const;

it.each(behaviors)("%s %s", async (scenario) => {
	await Promise.all(
		variants.map(async ({ kind, secure }) => {
			const env = environment(scenario, kind, secure);
			const oracle = await exec(process.execPath, [fixture], { env, timeout: 60_000 });
			const [compiled, interpreted] = binaries;
			const label = `${kind} tls=${secure}`;
			expect(await run(compiled!, env), label).toBe(oracle.stdout);
			expect(await run(interpreted!, env), label).toBe(oracle.stdout);
			if (!BULK.has(scenario))
				expect(await run(compiled!, { ...env, ...STRESS_ENV }), label).toBe(
					oracle.stdout,
				);
		}),
	);
});

it.each(variants)(
	"keeps no socket, descriptor or timer of 2,000 connections after $kind with TLS $secure",
	async ({ kind, secure }) => {
		const env = environment("serverMany", kind, secure);
		// Minor collections leave the few sockets that were promoted while they were open.
		expect(await run(binaries[0]!, { ...env, MAL_GC_MAJOR_EVERY: "2" })).toBe(
			'{"ok":2000} 2000\nkept false false 0\n',
		);
	},
);
