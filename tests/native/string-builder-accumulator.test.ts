import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-builder-accumulator.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-builder-accumulator-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("function-local string accumulators", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "string-builder-accumulator",
			outDir,
		}));
		expected = nodeReferenceOutput([fixture]);
	});

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`builds the same strings as Node.js at every observation in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		});
	}
});
