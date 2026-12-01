import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, waitForPort } from "../../src/test-harness.ts";

const directory = mkdtempSync(join(tmpdir(), "mal-tls-transfer-"));
const payload = join(directory, "payload");
const fixture = "tests/local/node-tls-large-transfer.cjs";
const exec = promisify(execFile);
let binary: string;

beforeAll(() => {
	writeFileSync(payload, randomBytes(3 * 1024 * 1024 + 53));
	binary = buildNativeBinary({
		fixture,
		name: "tls-large-transfer",
		outDir: directory,
		mainFile: HOST_MAIN,
		evalEnabled: false,
		realmsEnabled: false,
		intlEnabled: false,
		temporalEnabled: false,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it.each(["tls", "https"])(
	"preserves multi-megabyte %s transfers with Node as either peer",
	async (protocol) => {
		const env = { ...process.env, TLS_PROTOCOL: protocol, TLS_PAYLOAD: payload };
		for (const nativeServer of [false, true]) {
			const server = spawn(
				nativeServer ? binary : process.execPath,
				nativeServer ? [] : [fixture],
				{ env, stdio: ["ignore", "pipe", "pipe"] },
			);
			let stderr = "";
			server.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			try {
				const port = await waitForPort(server);
				const client = await exec(
					nativeServer ? process.execPath : binary,
					nativeServer ? [fixture] : [],
					{
						env: { ...env, TLS_PORT: String(port) },
						timeout: 15000,
					},
				);
				expect(client.stdout.trim()).toBe("pass");
			} catch (error) {
				throw new Error(`${nativeServer ? "native" : "Node"} server: ${stderr}`, {
					cause: error,
				});
			} finally {
				server.kill();
			}
		}
	},
);
