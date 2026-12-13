import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-host-header.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-host-header-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-http-host-header",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("refuses HTTP/1.1 requests without Host unless requireHostHeader is off, as Node does", () => {
	const oracle = nodeReferenceOutput([fixture], { timeout: 30000 });
	expect(runToStdout(binary)).toBe(oracle);
});
