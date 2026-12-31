import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it.each([
	["constructs for classes, parents and targets that change", "constructions", "locked"],
	[
		"passes on arguments as the program iterates arrays",
		"constructions-iteration",
		"mutable",
	],
] as const)("%s", (_behaviour, name, primordials) => {
	const fixture = `tests/local/${name}.cjs`;
	const outDir = mkdtempSync(join(tmpdir(), "mal-constructions-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name,
			outDir,
			config: resolveBuildConfig({ engine: { primordials } }),
		});
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
