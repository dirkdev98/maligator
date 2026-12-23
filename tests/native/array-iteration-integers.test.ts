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

const fixture = "tests/local/array-iteration-integers.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-iteration-integers-"));

describe("for-of integer arithmetic over Arrays", () => {
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-iteration-integers",
			outDir,
		}));
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it("matches Node when compiled", () => {
		expect(runToStdout(compiled, { timeoutMs: 60_000 })).toBe(expected);
	});

	it("matches Node under compiled GC stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
	});

	it("matches Node when interpreted", () => {
		expect(runToStdout(interpreted, { timeoutMs: 60_000 })).toBe(expected);
	});

	it("matches Node under interpreted GC stress", () => {
		expect(runToStdout(interpreted, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
			expected,
		);
	});
});
