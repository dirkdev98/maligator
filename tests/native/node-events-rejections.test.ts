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

it("captures rejected listener results with Node forwarding and tick ordering", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-node-events-rejections-"));
	const fixture = "tests/local/node-events-rejections.cjs";
	try {
		const expected = nodeReferenceOutput([fixture]).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-events-rejections",
			outDir: directory,
			mainFile: HOST_MAIN,
			evalEnabled: false,
			realmsEnabled: false,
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
