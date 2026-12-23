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

const fixture = "tests/local/string-code-points.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-string-code-points-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("String iterator code points", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "string-code-points",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		}));
		expected = nodeReferenceOutput([fixture]);
	});

	it.each(["compiled", "interpreted"] as const)(
		"preserves UTF-16, fallthrough, escaping observations and patched protocols in %s mode",
		(mode) => {
			const binary = mode === "compiled" ? compiled : interpreted;
			for (const stress of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env: stress })).toBe(expected);
		},
	);
});
