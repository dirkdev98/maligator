import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("exposes the shared filesystem constants with Node descriptors and named-import behavior", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-fs-promises-constants-"));
	const fixture = "tests/local/node-fs-promises-constants.mjs";
	try {
		const expected = nodeReferenceOutput([fixture]).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-fs-promises-constants",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				expect(runToStdout(binary, { env }).trim()).toBe(expected);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
