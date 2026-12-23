import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinaryResult,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

/** Owner: H, one description of a collecting exit for both backends. */

const outDir = mkdtempSync(join(tmpdir(), "mal-collecting-exits-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const PROGRAM = "tests/local/collecting-exits.js";

test.each(["conservative", "precise"] as const)(
	"every exit collects, has its effects once and leaves the root stacks as it found them with %s roots",
	(nativeStackRoots) => {
		const { binaryPath } = buildNativeBinaryResult({
			fixture: PROGRAM,
			name: `collecting-exits-${nativeStackRoots}`,
			outDir,
			mainFile: "tests/fixtures/collecting-exits/main.c",
			nativeStackRoots,
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		});
		// The program numbers its effects.
		const expected = nodeReferenceOutput([PROGRAM]);
		// The runtime counts its collections only for its statistics.
		for (const env of [{}, { ...STRESS_ENV, MAL_GC_STATS: "1" }])
			expect(runToStdout(binaryPath, { env, timeoutMs: 120_000 })).toBe(expected);
	},
);
