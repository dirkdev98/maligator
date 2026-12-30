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

const fixture = "tests/local/several-call-targets.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-several-call-targets-"));

describe("calls that can reach several functions", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "several-call-targets",
			outDir,
		}));
	}, 600_000);
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("reach the function that the receiver has, also one that no guess names", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("keep their function, receiver and arguments alive on every way", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	});
});
