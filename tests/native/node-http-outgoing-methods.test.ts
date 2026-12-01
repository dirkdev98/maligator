import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

it("applies outgoing prototype overrides to the headers and bodies on both sides of an HTTP exchange", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-http-outgoing-methods-"));
	try {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/node-http-outgoing-methods.mjs",
			name: "node-http-outgoing-methods",
			mainFile: HOST_MAIN,
			outDir,
		});
		for (const binary of [compiled, interpreted]) {
			expect(JSON.parse(runToStdout(binary))).toEqual([
				"relay!!",
				"write(write(first)end(last))end(reply)",
			]);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
