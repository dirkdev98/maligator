import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/character-codes.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-character-codes-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

it.each(["locked", "mutable"] as const)(
	"codes of characters are the numbers that Node gives (%s built-ins)",
	(primordials) => {
		const binary = buildNativeBinary({
			fixture,
			name: `character-codes-${primordials}`,
			compiled: true,
			config: resolveBuildConfig({ engine: { primordials } }),
			outDir,
		});
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	},
	600_000,
);
