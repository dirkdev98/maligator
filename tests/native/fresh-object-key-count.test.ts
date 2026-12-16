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

const fixture = "tests/local/fresh-object-key-count.mjs";
const replacedKeys = "replaced keys sees the original record";
const scenarios = nodeReferenceOutput([fixture], {
	env: { ...process.env, KEY_COUNT_CASE: "list" },
})
	.trim()
	.split("\n");

describe.each(["locked", "mutable"] as const)(
	"fresh object key counts under %s primordials",
	(primordials) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-fresh-object-key-count-"));
		let binaries: Array<string>;
		beforeAll(() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `fresh-object-key-count-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials, realms: false } }),
			});
			binaries = [pair.compiled, pair.interpreted];
		});
		afterAll(() => rmSync(outDir, { recursive: true, force: true }));

		it.each(
			primordials === "locked"
				? scenarios.filter((scenario) => scenario !== replacedKeys)
				: [replacedKeys],
		)("preserves %s", (scenario) => {
			const env = { KEY_COUNT_CASE: scenario };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const binary of binaries)
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		});
	},
);
