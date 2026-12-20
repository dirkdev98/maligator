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

it.each(["mutable", "locked"] as const)(
	"preserves %s synchronous callback captures and lifetime fallbacks",
	(primordials) => {
		const fixture = "tests/local/synchronous-callback-captures.mjs";
		const expected = nodeReferenceOutput([fixture]);
		const outDir = mkdtempSync(join(tmpdir(), "mal-synchronous-callback-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "synchronous-callback",
				outDir,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false, intl: { enabled: false } },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
					expected,
				);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);
