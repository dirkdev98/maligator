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

it("rejects or ignores input after the compressed data like Node", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-zlib-trailing-input-test-"));
	const fixture = "tests/local/node-zlib-trailing-input.mjs";
	try {
		const expected = nodeReferenceOutput(["--no-deprecation", fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-zlib-trailing-input",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				expect(runToStdout(binary, { env })).toBe(expected);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
