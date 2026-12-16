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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/array-filter-count.mjs";

describe.each(["mutable", "locked"] as const)(
	"filter length with %s primordials",
	(primordials) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-array-filter-count-"));
		let binaries: Array<string>;
		beforeAll(() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "array-filter-count",
				outDir,
				config: resolveBuildConfig({
					engine: { primordials, realms: true },
				}),
			});
			binaries = [pair.compiled, pair.interpreted];
		});
		afterAll(() => rmSync(outDir, { recursive: true, force: true }));
		const scenarios = nodeReferenceOutput([fixture], {
			env: { ...process.env, FILTER_COUNT_CASE: "list" },
		})
			.trim()
			.split("\n")
			.filter(
				(scenario) =>
					primordials === "mutable" ||
					(scenario !== "visits inherited indices and skips absent indices" &&
						scenario !== "reads the custom species result length"),
			);
		it.each(scenarios)("preserves %s in a fresh VM", (scenario) => {
			const env = { FILTER_COUNT_CASE: scenario };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const binary of binaries) {
				expect(runToStdout(binary, { env })).toBe(expected);
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		});
	},
);
