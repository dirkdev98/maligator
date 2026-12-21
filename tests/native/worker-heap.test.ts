import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

let outDir: string;
let binary: string;

beforeAll(() => {
	outDir = mkdtempSync(join(tmpdir(), "mal-worker-heap-"));
	binary = buildNativeBinary({
		fixture: "tests/local/worker-heap/main.mjs",
		name: "worker-heap",
		outDir,
	});
});

afterAll(() => {
	if (outDir) rmSync(outDir, { recursive: true, force: true });
});

it.each(["managed", "backing stores"])(
	"reports a worker over its heap limit (%s) and keeps its parent and sibling running",
	(mode) => {
		expect(runToStdout(binary, { env: { WORKER_HEAP_TEST: mode } })).toBe("done\n");
	},
);

it("keeps a worker running when a collection reclaims enough memory", () => {
	expect(runToStdout(binary, { env: { WORKER_HEAP_TEST: "reclaimable" } })).toBe(
		"done\n",
	);
});
