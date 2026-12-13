import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-stream-transform-backpressure.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-stream-transform-backpressure-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Transform backpressure", () => {
	let binaries: { compiled: string; interpreted: string };
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "stream-transform-backpressure",
			mainFile: HOST_MAIN,
			outDir,
		});
	});

	it("holds writes while the readable side is full, as Node does", () => {
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	});
});
