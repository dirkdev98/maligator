import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

it("matches Node's Buffer operations as a fixed view shrinks, regrows and detaches", () => {
	const fixture = "tests/local/node-buffer-view-extent.mjs";
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	const outDir = mkdtempSync(join(tmpdir(), "mal-buffer-view-extent-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-buffer-view-extent",
			outDir,
			mainFile: HOST_MAIN,
		});
		for (const backend of ["compiled", "interpreted"] as const) {
			expect.soft(runToStdout(pair[backend]), backend).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
