import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it.each([
	{ primordials: "locked", profile: false },
	{ primordials: "mutable", profile: false },
	{ primordials: "locked", profile: true },
] as const)(
	"selects string and number switch cases with $primordials primordials and profiling $profile",
	({ primordials, profile }) => {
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
				environment: profile ? { ...process.env, MAL_PERF_STATS: "1" } : process.env,
				profileEnabled: profile,
				nativeStackRoots: "precise",
				mainFile: HOST_MAIN,
			});
			const expected = nodeReferenceOutput(["--expose-gc", fixture]);
			for (const env of [{ MAL_HOST_GC: "1" }, { ...STRESS_ENV, MAL_HOST_GC: "1" }])
				expect(runToStdout(binary, { env, timeoutMs: 120000 })).toBe(expected);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300000,
);
