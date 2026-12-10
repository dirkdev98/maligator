import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-tls-handshake-timeout-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

type Trickled = { closedAfterMs: number; errors: Array<string> };

describe("node:tls handshakeTimeout", () => {
	let result: { unobserved: Trickled; observed: Trickled };

	beforeAll(() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-tls-handshake-timeout.mjs",
			name: "node-tls-handshake-timeout",
			mainFile: HOST_MAIN,
			outDir,
		});
		result = JSON.parse(runToStdout(binary, { timeoutMs: 20_000 })) as typeof result;
	});

	it("aborts a handshake that outlasts the timeout however slowly the peer trickles it", () => {
		// The fixture gives up on its own after 3 s.
		expect(result.unobserved.closedAfterMs).toBeGreaterThanOrEqual(200);
		expect(result.unobserved.closedAfterMs).toBeLessThan(2000);
	});

	it("reports the timeout to tlsClientError listeners", () => {
		expect(result.observed.errors).toEqual(["ERR_TLS_HANDSHAKE_TIMEOUT"]);
	});
});
