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

describe("returned record call targets", () => {
	it.each([
		["mutable", HOST_MAIN],
		["locked", HOST_MAIN],
		["locked", "runtime/test262_main.c"],
	] as const)(
		"preserves closures, writes, escapes and traps with %s primordials and %s",
		(primordials, mainFile) => {
			const outDir = mkdtempSync(join(tmpdir(), "mal-record-targets-"));
			try {
				const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/record-call-targets.js",
					name: "record-call-targets",
					outDir,
					mainFile,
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
					assertExactLines(runToStdout(binary, { env }), ["record-call-targets PASS"]);
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
});
