import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/computed-object-literals.mjs";

describe("computed object literal keys", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-computed-object-literals-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each(["locked", "mutable"] as const)(
		"preserves property definitions under %s primordials in both backends",
		(primordials) => {
			const env = {
				...process.env,
				MAL_TEST_MUTABLE_SYMBOL: primordials === "mutable" ? "1" : "0",
			};
			const config = resolveBuildConfig({
				engine: { primordials, eval: false, realms: false },
			});
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `computed-object-literals-${primordials}`,
				config,
				outDir,
			});
			const expected = nodeReferenceOutput([fixture], { env });
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		},
	);
});
