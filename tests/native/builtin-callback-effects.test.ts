import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

describe("builtin callback effects", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves callback state, validation and suspension with %s primordials",
		(primordials) => {
			const outDir = mkdtempSync(join(tmpdir(), "mal-callback-effects-"));
			try {
				const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/builtin-callback-effects.js",
					name: "builtin-callback-effects",
					mainFile: HOST_MAIN,
					outDir,
					nativeStackRoots: "precise",
					config: resolveBuildConfig({
						engine: { primordials, eval: false, realms: false },
					}),
				});
				const env = {
					MAL_HOST_GC: "1",
					...(process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
						? { MAL_GC_VERIFY: "1" }
						: STRESS_ENV),
				};
				for (const binary of [compiled, interpreted])
					assertExactLines(runToStdout(binary, { env }), [
						"builtin-callback-effects PASS",
					]);
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
});
