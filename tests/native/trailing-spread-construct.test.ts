import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
const expected = [
	"selected callee, order and cached next",
	"abrupt completion and stack cleanup",
	"bound and proxy constructors",
	"iterable and fallback construction",
];

it.each(["mutable", "locked"] as const)(
	"preserves %s iterable construction",
	(primordials) => {
		const fixture = "tests/local/trailing-spread-construct.mjs";
		const outDir = mkdtempSync(join(tmpdir(), "mal-spread-construct-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "spread-construct",
				outDir,
				nativeStackRoots: "precise",
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false, intl: { enabled: false } },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				assertExactLines(runToStdout(binary), expected);
				assertExactLines(
					runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 }),
					expected,
				);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);
