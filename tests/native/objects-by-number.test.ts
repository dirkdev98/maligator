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

const fixture = "tests/local/objects-by-number.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-objects-by-number-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("plain objects with numbers for names", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "objects-by-number",
			outDir,
		}));
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it("give and take the same values as in Node, wherever the number is", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("keep what they get under GC stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	});
});
