import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
	HOST_MAIN,
} from "../../src/test-harness.ts";

describe("read-only parameter field entries", () => {
	it.each(["locked", "mutable"] as const)(
		"preserves object observation and overridden methods with %s primordials under GC stress",
		(primordials) => {
			const outDir = mkdtempSync(join(tmpdir(), "mal-read-only-fields-"));
			try {
				const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/read-only-field-entries.js",
					name: "read-only-field-entries",
					mainFile: HOST_MAIN,
					config: resolveBuildConfig({
						engine: {
							primordials,
							eval: primordials === "mutable",
							realms: primordials === "mutable",
						},
					}),
					outDir,
				});
				for (const binary of [compiled, interpreted])
					assertExactLines(
						runToStdout(binary, { env: { MAL_HOST_GC: "1", ...STRESS_ENV } }),
						["read-only-field-entries PASS"],
					);
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
	);
});
