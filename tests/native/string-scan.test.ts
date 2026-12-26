import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-scan.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-string-scan-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("pure String scans", () => {
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let expected: Record<string, unknown>;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "string-scan",
			outDir,
		});
		expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
	});
	describe.each(["compiled", "interpreted"] as const)("%s mode", (mode) => {
		let ordinary: Record<string, unknown>;
		let stressed: Record<string, unknown>;
		beforeAll(() => {
			const binary = binaries[mode];
			ordinary = JSON.parse(runToStdout(binary)) as Record<string, unknown>;
			stressed = JSON.parse(runToStdout(binary, { env: STRESS_ENV })) as Record<
				string,
				unknown
			>;
		});

		it.each(["copies", "segments", "counts", "resets", "errors", "iterators"])(
			"preserves %s output",
			(behavior) => {
				expect(expected).toHaveProperty(behavior);
				expect(ordinary[behavior]).toEqual(expected[behavior]);
				expect(stressed[behavior]).toEqual(expected[behavior]);
			},
		);
	});
});
