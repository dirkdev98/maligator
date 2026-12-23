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

const fixture = "tests/local/loop-region-reentry.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-loop-region-reentry-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("numeric loops whose elements change kind partway", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "loop-region-reentry",
			outDir,
		}));
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`finishes every iteration like Node in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
		});
	}
});
