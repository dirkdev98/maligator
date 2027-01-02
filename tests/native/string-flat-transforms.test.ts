import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-flat-transforms.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-string-flat-transforms-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("String case mapping, replacement, splitting, trimming and search", () => {
	let pair: BackendPairResult;
	let expected: string;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "string-flat-transforms",
			outDir,
		});
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"matches Node across Latin-1, two-byte, sliced and concatenated strings when %s",
		(backend) => {
			expect(runToStdout(pair[backend])).toBe(expected);
		},
	);

	it("keeps every result live under GC stress", () => {
		expect(runToStdout(pair.compiled, { env: STRESS_ENV })).toBe(expected);
	});
});

describe("Methods, comparisons and concatenations of short strings", () => {
	// Only when a program can't replace the methods does a call know which one it enters.
	it.each(["locked", "mutable"] as const)(
		"match Node with %s built-ins",
		(primordials) => {
			const shortCalls = "tests/local/string-short-calls.js";
			const pair = buildBackendPairFromOneProgramImage({
				fixture: shortCalls,
				name: `string-short-calls-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			const expected = nodeReferenceOutput([shortCalls]);
			expect(runToStdout(pair.compiled)).toBe(expected);
			expect(runToStdout(pair.interpreted)).toBe(expected);
		},
	);
});
