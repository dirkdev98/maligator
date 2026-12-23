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

const fixture = "tests/local/array-includes-direct.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-array-includes-direct-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Array includes and indexOf", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-includes-direct",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		}));
		expected = nodeReferenceOutput([fixture]);
	});

	it.each(["compiled", "interpreted"] as const)(
		"preserves indexed search and observable fallbacks in %s mode",
		(mode) => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(expected);
		},
	);

	it("keeps search operands alive under GC stress", () => {
		for (const binary of [compiled, interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	});
});
