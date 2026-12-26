import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-net-server-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = "tests/local/node-net-server.mjs";

describe("node:net servers", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput(["--no-deprecation", fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "node-net-server-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "node-net-server-interpreted",
			mainFile: HOST_MAIN,
			outDir,
			compiled: false,
		});
	});

	it("matches Node compiled", () => {
		expect(runToStdout(compiled, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node interpreted", () => {
		expect(runToStdout(interpreted, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	});
});

it("links a production plain TCP server, which leaves out the TLS runtime", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/node-net-plain-tcp.mjs",
		name: "node-net-plain-tcp",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({}),
		production: true,
		// The production layout check needs a binary without instrumentation references.
		environment: { MAL_ASAN: "0", MAL_UBSAN: "0", MAL_TSAN: "0" },
	});
	expect(runToStdout(binary, { timeoutMs: 30000 })).toBe("pong\n");
	const symbols = execFileSync("nm", [binary], {
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024,
	});
	expect(symbols).toMatch(/\b[Tt] _?mal_host_install_node_net$/m);
	expect(symbols).not.toMatch(
		/\b[Tt] _?mal_(?:host_install_node_tls|tls_(?:client|server)_config_create)$/m,
	);
});

it.runIf(process.platform === "linux")(
	"configures TCP options before emitting connection",
	() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-net-server-socket-options.mjs",
			mainFile: "tests/native/fixtures/net-server-socket-options.c",
			name: "node-net-server-socket-options",
			outDir,
		});
		expect(runToStdout(binary, { timeoutMs: 5000 })).toBe(
			"accepted 1 1 19\noverridden 0 0\nthrowing options closed peers\n",
		);
	},
);
