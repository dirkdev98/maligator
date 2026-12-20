import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("retains private receivers and results through guarded layout hits, GC in getters, setters, proxies and throws", () => {
	const fixture = "tests/local/guarded-layout-roots.mjs";
	const directory = mkdtempSync(join(tmpdir(), "mal-layout-roots-"));
	try {
		const expected = nodeReferenceOutput(["--expose-gc", fixture]);
		const options = {
			fixture,
			name: "guarded-layout-roots",
			outDir: directory,
			mainFile: HOST_MAIN,
			nativeStackRoots: "precise" as const,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		};
		const { interpreted } = buildBackendPairFromOneProgramImage(options);
		for (const binary of [interpreted])
			for (const stress of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env: { MAL_HOST_GC: "1", ...stress } })).toBe(
					expected,
				);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 300_000);
