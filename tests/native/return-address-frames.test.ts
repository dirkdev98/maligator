import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/return-address-frames.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-return-address-frames-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Frames of a stack trace", () => {
	it("name the function and position of each call as Node does", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "return-address-frames",
			outDir,
			mainFile: HOST_MAIN,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { timeoutMs: 60000 })).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
});
