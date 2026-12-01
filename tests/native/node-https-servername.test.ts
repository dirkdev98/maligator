import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN } from "../../src/test-harness.ts";

const exec = promisify(execFile);
const directory = mkdtempSync(join(tmpdir(), "mal-https-servername-"));
const fixture = "tests/local/node-https-servername.cjs";
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		outDir: directory,
		name: "https-client",
		mainFile: HOST_MAIN,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it.each([
	["names", "sends the effective request or Agent name and honors an empty name"],
	["verification", "checks the override or fallback host against the certificate"],
	["pool", "reuses connections only within the effective SNI name"],
])("%s %s", async (scenario) => {
	const helloNames: Array<string> = [];
	const server = createServer(
		{
			cert: readFileSync("tests/fixtures/tls/localhost-server-cert.pem"),
			key: readFileSync("tests/fixtures/tls/localhost-server-key.pem"),
			SNICallback(name, callback) {
				helloNames.push(name);
				callback(null);
			},
		},
		(req, res) => {
			res.end(
				JSON.stringify([(req.socket as TLSSocket).servername, req.socket.remotePort]),
			);
		},
	);
	await new Promise<void>((ready, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", ready);
	});
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing port");
		const env = {
			...process.env,
			HTTPS_PORT: String(address.port),
			HTTPS_CASE: scenario,
			NODE_EXTRA_CA_CERTS: resolve("tests/fixtures/tls/localhost-cert.pem"),
		};
		const oracle = await exec(process.execPath, [fixture], { env, timeout: 10000 });
		expect(oracle.stdout.trim()).toBe("PASS");
		const expectedNames = helloNames.splice(0);
		const actual = await exec(binary, [], { env, timeout: 10000 });
		expect(actual.stdout).toBe(oracle.stdout);
		// Rejected handshakes have no HTTP response to carry the received name.
		if (scenario === "verification") expect(helloNames).toEqual(expectedNames);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((done) => {
			server.close(() => done());
		});
	}
});
