import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/iterable-fusion.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-iterable-fusion-native-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("for...of over a private iterable of closure literals", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let expected: Record<string, unknown>;
	beforeAll(() => {
		expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "iterable-fusion",
			outDir,
			config: resolveBuildConfig({}),
			production: true,
		});
	});
	it("binds undefined on exhaustion and closes a private iterator after its first value", () => {
		for (const binary of [pair.compiled, pair.interpreted])
			expect(
				(JSON.parse(runToStdout(binary)) as Record<string, unknown>).destructuring,
			).toEqual(expected.destructuring);
	});
	it.each([
		{ scenario: "traversal", behavior: "preserves next and return calls per traversal" },
		{
			scenario: "closing",
			behavior: "propagates return exceptions on break and discards them on throw",
		},
		{ scenario: "nextExceptions", behavior: "leaves the iterator open when next throws" },
		{ scenario: "sharedState", behavior: "shares enclosing bindings with the consumer" },
	])("$behavior", ({ scenario }) => {
		for (const binary of [pair.compiled, pair.interpreted])
			expect(
				(JSON.parse(runToStdout(binary)) as Record<string, unknown>)[scenario],
			).toEqual(expected[scenario]);
	});
	it("preserves iteration state through collection", () => {
		for (const binary of [pair.compiled, pair.interpreted])
			expect(JSON.parse(runToStdout(binary, { env: STRESS_ENV }))).toEqual(expected);
	});
});
