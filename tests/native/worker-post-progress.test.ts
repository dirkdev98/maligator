import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

let outDir: string;
let binary: string;

beforeAll(() => {
	outDir = mkdtempSync(join(tmpdir(), "mal-worker-post-progress-"));
	binary = buildNativeBinary({
		fixture: "tests/local/worker-post-progress/main.mjs",
		name: "worker-post-progress",
		outDir,
	});
}, 300_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("preserves primitive values and transferred bytes in a mixed synchronous inbox", () => {
	expect(runToStdout(binary, { env: { WORKER_PROGRESS_CASE: "mixed" } }).trim()).toBe(
		"mixed inbox preserved",
	);
});

it("posts a burst while the peer waits for the poster to notify it", () => {
	expect(runToStdout(binary).trim()).toBe("both blocked receivers drained");
});
