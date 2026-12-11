import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-detached-head.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-detached-head-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
it("commits writeHead on a detached ServerResponse as Node does", () => {
	const expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 5000,
	});
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-detached-head",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(pair.compiled)).toBe(expected);
	expect(runToStdout(pair.interpreted)).toBe(expected);
});
