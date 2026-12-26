import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

const fixture = "tests/local/typed-array-subarray-length.mjs";

describe.each(["locked", "mutable"] as const)(
	"TypedArray subarray extents with %s primordials",
	(primordials) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-typed-array-subarray-length-"));
		let binaries: Array<string>;
		beforeAll(() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "typed-array-subarray-length",
				outDir,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			binaries = [pair.compiled, pair.interpreted];
		});
		afterAll(() => rmSync(outDir, { recursive: true, force: true }));
		const scenarios = nodeReferenceOutput([fixture], {
			env: {
				...process.env,
				MAL_VIEW_EXTENT_CASE: primordials === "locked" ? "list-locked" : "list",
			},
		})
			.trim()
			.split("\n");
		it.each(scenarios)("%s", (scenario) => {
			const env = { MAL_VIEW_EXTENT_CASE: scenario };
			const expected = nodeReference(scenario, () =>
				nodeReferenceOutput([fixture], {
					env: { ...process.env, ...env },
				}),
			);
			for (const binary of binaries) {
				expect(runToStdout(binary, { env })).toBe(expected);
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		});
	},
);
