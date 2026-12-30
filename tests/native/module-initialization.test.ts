import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-module-initialization-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["literals that a module body prepares", "module-literal-data"],
	["modules that call `require` with known names", "linked-requires"],
])("%s", (_subject, name) => {
	const fixture = `tests/local/${name}/main.cjs`;
	let expected: string;
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name,
			nativeStackRoots: "precise",
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		});
	}, 120_000);

	test.each(["compiled", "interpreted"] as const)(
		"match Node in %s code, also while collecting",
		(backend) => {
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(pair[backend], { env })).toBe(expected);
		},
	);
});
