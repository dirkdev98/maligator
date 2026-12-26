import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = resolve("tests/local/string-comparison-facts.mjs");
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput(["--expose-gc", fixture]);
});

it.each([false, true])(
	"preserves String comparison lengths across joins and hidden entries with profiling %s",
	(profile) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-string-facts-"));
		try {
			const config = resolveBuildConfig({
				engine: {
					primordials: "locked",
					eval: false,
					realms: false,
					temporal: false,
					intl: { enabled: false },
				},
			});
			for (const compiled of [true, false]) {
				const binary = buildNativeBinary({
					fixture: fixture,
					name: `string-facts-${compiled}`,
					outDir: directory,
					config,
					compiled,
					profileEnabled: profile,
					nativeStackRoots: "precise",
					mainFile: HOST_MAIN,
				});
				for (const env of [{ MAL_HOST_GC: "1" }, { ...STRESS_ENV, MAL_HOST_GC: "1" }])
					expect(runToStdout(binary, { env, timeoutMs: 120000 })).toBe(expected);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300000,
);
