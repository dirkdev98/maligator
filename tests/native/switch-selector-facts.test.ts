import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

it.each(["locked", "mutable"] as const)(
	"selects string and number switch cases with %s primordials",
	(primordials) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-switch-facts-"));
		try {
			const fixture = resolve("tests/local/switch-selector-facts.js");
			const config = resolveBuildConfig({
				engine: {
					primordials,
					eval: false,
					realms: false,
					temporal: false,
					intl: { enabled: false },
				},
			});
			const binary = buildNativeBinary({
				fixture,
				name: "switch-facts",
				outDir: directory,
				config,
				environment: process.env,
				nativeStackRoots: "precise",
				mainFile: HOST_MAIN,
			});
			for (const env of [{ MAL_HOST_GC: "1" }, { ...STRESS_ENV, MAL_HOST_GC: "1" }])
				assertExactLines(runToStdout(binary, { env, timeoutMs: 120000 }), [
					"switch-selector-facts PASS",
				]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300000,
);
