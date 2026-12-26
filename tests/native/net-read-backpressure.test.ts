import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-net-read-backpressure-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("node:net sockets nobody reads", () => {
	let result: {
		buffered: number;
		uploadPending: boolean;
		trickleBuffered: number;
		grownMiB: number;
	};

	beforeAll(() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/net-read-backpressure.mjs",
			name: "net-read-backpressure",
			mainFile: HOST_MAIN,
			outDir,
		});
		result = JSON.parse(runToStdout(binary, { timeoutMs: 20_000 })) as typeof result;
	});

	it("stop reading once their buffer is full", () => {
		// Node holds about 96 KiB of the 8 MiB upload; reading it all was the failure.
		expect(result.buffered).toBeGreaterThan(0);
		expect(result.uploadPending).toBe(true);
		expect(result.buffered).toBeLessThan(1024 * 1024);
	});

	it("keep one-byte reads from pinning a whole read buffer each", () => {
		// A 64 KiB buffer per byte grew this by about 16 MiB.
		expect(result.trickleBuffered).toBeGreaterThan(0);
		expect(result.grownMiB).toBeLessThan(6);
	});
});
