import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("matches Node's Buffer operations as a fixed view shrinks, regrows and detaches", () => {
	const fixture = "tests/local/node-buffer-view-extent.mjs";
	const expected = nodeReferenceOutput([fixture]);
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

it("keeps a Buffer method resolved while its arguments are evaluated", () => {
	const fixture = "tests/local/node-buffer-numeric-method.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-buffer-numeric-method-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-buffer-numeric-method",
			outDir,
			mainFile: HOST_MAIN,
			nativeStackRoots: "precise",
		});
		expect(runToStdout(pair.compiled)).toBe(expected);
		expect(runToStdout(pair.compiled, { env: STRESS_ENV })).toBe(expected);
		expect(runToStdout(pair.interpreted)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
