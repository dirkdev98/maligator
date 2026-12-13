import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-websocket-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = "tests/local/node-websocket.mjs";
// The wss session trusts the fixture CA the way Node tests do, through the environment.
const TRUST_ENV = {
	NODE_EXTRA_CA_CERTS: path.resolve("tests/fixtures/tls/localhost-cert.pem"),
};

describe("global WebSocket client", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput(["--no-deprecation", fixture], {
			env: { ...process.env, ...TRUST_ENV },
		});
		compiled = buildNativeBinary({
			fixture,
			name: "node-websocket-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "node-websocket-interpreted",
			mainFile: HOST_MAIN,
			outDir,
			compiled: false,
		});
	});

	it("matches Node compiled", () => {
		expect(runToStdout(compiled, { env: TRUST_ENV, timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node interpreted", () => {
		expect(runToStdout(interpreted, { env: TRUST_ENV, timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(
			runToStdout(compiled, { env: { ...STRESS_ENV, ...TRUST_ENV }, timeoutMs: 60000 }),
		).toBe(expected);
	});
});

describe("global WebSocket against a server that accepts and never answers", () => {
	const stalledFixture = "tests/local/websocket-stalled-handshake.mjs";

	it("fails after undici's connect timeout with an error and close 1006", async () => {
		const node = promisify(execFile)(process.execPath, [stalledFixture], {
			encoding: "utf8",
			timeout: 30_000,
		});
		const binary = buildNativeBinary({
			fixture: stalledFixture,
			name: "websocket-stalled-handshake",
			mainFile: HOST_MAIN,
			outDir,
		});
		expect(runToStdout(binary, { timeoutMs: 30_000 })).toBe((await node).stdout);
	}, 120_000);
});
