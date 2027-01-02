import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("text that JSON.stringify and replace build", () => {
	const fixture = "tests/local/text-result-boundaries.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-text-result-boundaries-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("keeps its contents on both sides of the length that fits a string's cell", () => {
		const expected = nodeReferenceOutput([fixture]);
		const binary = buildNativeBinary({
			fixture,
			name: "text-result-boundaries",
			compiled: true,
			nativeStackRoots: "precise",
			outDir,
		});
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
	});
});
