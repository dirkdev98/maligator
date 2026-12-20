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

const verificationEnv = {
	MAL_HOST_GC: "1",
	...(process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
		? { MAL_GC_VERIFY: "1" }
		: STRESS_ENV),
};

describe("conditional own-slot call effects", () => {
	it.each(["production", "separate calls"] as const)(
		"preserves slot effects and observations under GC stress with %s",
		(mode) => {
			const outDir = mkdtempSync(join(tmpdir(), "mal-own-slot-call-effects-"));
			try {
				const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/own-slot-call-effects.js",
					name: "own-slot-call-effects",
					mainFile: HOST_MAIN,
					outDir,
					nativeStackRoots: "precise",
					config: resolveBuildConfig({
						engine: { primordials: "mutable", eval: false, realms: false },
					}),
					...(mode === "separate calls"
						? {
								coreOptimizationBenchmarkAblation: {
									family: "inlining-cross-call" as const,
								},
							}
						: {}),
				});
				for (const binary of [compiled, interpreted])
					assertExactLines(runToStdout(binary, { env: verificationEnv }), [
						"own-slot-call-effects PASS",
					]);
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
});
