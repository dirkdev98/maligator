import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/known-object-observation.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-known-object-observation-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("known builtin object observations", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves materialized identity, descriptors, freeze, and GC under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `known-object-observation-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["freezeRead", "semantics"]) {
				const env = {
					MAL_PRIMORDIALS: primordials,
					OBJECT_OBSERVER_CASE: mode,
					MAL_HOST_GC: "1",
				};
				const expected = nodeReferenceOutput(["--expose-gc", fixture], {
					env: { ...process.env, ...env },
				});
				for (const binary of [pair.compiled, pair.interpreted])
					for (const stress of [{}, STRESS_ENV])
						expect(
							runToStdout(binary, { env: { ...env, ...stress }, timeoutMs: 60000 }),
						).toBe(expected);
			}
		},
		600000,
	);
});
