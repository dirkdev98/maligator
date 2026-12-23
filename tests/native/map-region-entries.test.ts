import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/map-region-entries.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-map-region-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Map entries destructured in loops", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves keys, reference values, GC and mutations across branches, handlers and loop generations under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `map-region-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["numeric", "references", "handler", "control"]) {
				const env = {
					MAL_HOST_GC: "1",
					MAL_MAP_MUTABLE: primordials,
					MAL_MAP_REGION_MODE: mode,
				};
				const expected = nodeReferenceOutput(["--expose-gc", fixture], {
					env: { ...process.env, ...env },
				});
				for (const binary of [pair.compiled, pair.interpreted])
					for (const stress of [{}, STRESS_ENV])
						expect(
							runToStdout(binary, {
								env: { ...env, ...stress },
								timeoutMs: 60_000,
							}),
							`${primordials}/${mode}/${binary}/${JSON.stringify(stress)}`,
						).toBe(expected);
			}
		},
		600_000,
	);
});
