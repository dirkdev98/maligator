import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-stream-sync-flow-memory-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const STREAMED = 256 * 1024 * 1024;

describe("synchronous stream flows over 256 MiB of fresh buffers", () => {
	let result: Record<string, { received: number; grownMiB: number }>;

	beforeAll(() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-stream-sync-flow-memory.mjs",
			name: "node-stream-sync-flow-memory",
			mainFile: HOST_MAIN,
			outDir,
		});
		result = JSON.parse(runToStdout(binary, { timeoutMs: 60_000 })) as typeof result;
	});

	// Each flow held every chunk until it returned to the event loop, growing by the
	// whole stream; collecting between chunks keeps it near a few MiB.
	it.each([
		["from", "Readable.from over a sync generator"],
		["read", "a Readable whose read() pushes synchronously"],
		["nextTick", "a chain of process.nextTick callbacks"],
	])("%s: %s releases chunks it has delivered", (flow) => {
		expect(result[flow]?.received).toBe(STREAMED);
		expect(result[flow]?.grownMiB).toBeLessThan(64);
	});
});
