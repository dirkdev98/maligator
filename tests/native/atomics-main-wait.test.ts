import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const fixture = "tests/local/atomics-main-wait.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-atomics-main-wait-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("lets Atomics.wait block the program's main thread as Node does", () => {
	const binary = buildNativeBinary({
		fixture,
		name: "atomics-main-wait",
		mainFile: HOST_MAIN,
		outDir,
	});
	const node = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 30_000,
	});
	expect(runToStdout(binary)).toBe(node);
});
