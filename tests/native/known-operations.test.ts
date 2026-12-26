import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/known-operations.mjs";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

it.each([
	["locked", false],
	["mutable", false],
	["locked", true],
] as const)(
	"preserves known-operation semantics with %s primordials and profiling %s",
	(primordials, profileEnabled) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-known-operations-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "known-operations",
				profileEnabled,
				config: resolveBuildConfig({ engine: { primordials } }),
				outDir,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600000,
);
