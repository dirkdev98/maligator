import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	HOST_MAIN,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const directory = mkdtempSync(join(tmpdir(), "mal-http-client-cancel-"));
const fixture = "tests/local/node-http-client-cancellation.cjs";
const exec = promisify(execFile);
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		outDir: directory,
		mainFile: HOST_MAIN,
		name: "http-cancellation",
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe.each(["http", "https"])("%s ClientRequest lifecycle", (protocol) => {
	let oracle: Array<string>;
	const traces: Array<Array<string>> = [];
	beforeAll(async () => {
		const serve = (req: IncomingMessage, res: ServerResponse) => {
			if (req.url === "/hangup") req.socket.destroy();
			else if (req.url === "/partial") res.write("part");
			else res.end("ok");
		};
		const server =
			protocol === "https"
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
				HTTP_CANCEL_PORT: String(address.port),
				HTTP_CANCEL_TLS: protocol === "https" ? "1" : "0",
				NODE_EXTRA_CA_CERTS: resolve("tests/fixtures/tls/localhost-cert.pem"),
			};
			const run = async (exe: string, args: ReadonlyArray<string>, stress = {}) => {
				const { stdout } = await exec(exe, args, {
					env: { ...env, ...stress },
					timeout: 20000,
				});
				const lines = stdout.trim().split("\n");
				expect(lines.pop()).toBe("done");
				return lines;
			};
			oracle = await run(process.execPath, [fixture]);
			for (const binary of [binaries.compiled, binaries.interpreted]) {
				const invocation = resolveHarnessExecutionInvocation(binary);
				for (const stress of [{}, STRESS_ENV])
					traces.push(await run(invocation.executable, invocation.args, stress));
			}
		} finally {
			server.closeAllConnections();
			await new Promise<void>((done) => {
				server.close(() => done());
			});
		}
	});
	it.each([
		["pre-signal", "rejects a pre-aborted signal with its cause"],
		["sync-signal", "cancels before socket assignment"],
		["connect-signal", "cancels an established socket with the signal reason"],
		["sync-abort", "closes before the abort event when assignment is pending"],
		["socket-abort", "emits abort before the assigned socket hangs up"],
		["socket-destroy", "reports a hang-up for destruction without an error"],
		["connect-destroy-error", "preserves the first destroy error"],
		["peer-close", "reports a peer hang-up before marking the request destroyed"],
		["response-destroy", "finishes the destroyed response before closing its request"],
		["rearm", "forwards only the first socket timeout to a request"],
		["queued-abort", "closes an aborted queued request when an Agent slot opens"],
		["option", "finishes a request after its timeout option fires"],
		["before", "arms setTimeout on connection when called before socket assignment"],
		["after", "registers setTimeout in socket listener order after connection"],
		["timeout-destroy", "preserves a timeout listener's explicit destroy error"],
	])("%s %s", (key) => {
		const select = (lines: Array<string>) =>
			lines.filter((line) => line.startsWith(`${key} `));
		const expected = select(oracle);
		expect(expected).toHaveLength(1);
		for (const trace of traces) expect(select(trace)).toEqual(expected);
	});
});
