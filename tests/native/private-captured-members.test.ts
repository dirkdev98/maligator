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
	[
		"keeps private member closures directly in their captures and preserves observable receivers",
		"private-captured-members",
	],
	["finds the private members of the objects that have them alone", "private-brands"],
])(
	"%s",
	(_, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const outDir = mkdtempSync(join(tmpdir(), "mal-private-captured-members-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				outDir,
				name,
				config: resolveBuildConfig({
					engine: { primordials: "locked", eval: false, realms: false },
				}),
			});
			const expected = nodeReferenceOutput([fixture]);
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);
