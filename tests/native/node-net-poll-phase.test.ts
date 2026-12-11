import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/node-net-poll-phase.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-net-poll-phase-"));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "node-net-poll-phase",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("runs the data events one poll found before their setImmediate callbacks, as Node does", () => {
	const oracle = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 30000,
	});
	expect(oracle).toContain("data a, data b, immediate a, immediate b");
	expect(runToStdout(binary, { timeoutMs: 30000 })).toBe(oracle);
});
