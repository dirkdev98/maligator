import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();
const fixture = "tests/local/number-predicate-regions.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-number-predicates-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("Number predicates over typed array and record fields", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves noncoercing predicates, Boolean branches and fallback with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `number-predicates-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"typed-finite",
				"typed-integer",
				"typed-safe",
				"typed-nan",
				"record-finite",
				"record-integer",
				"record-safe",
				"record-nan",
				"fallback",
				"effects",
			]) {
				const env = {
					NUMBER_PREDICATE_MODE: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected = nodeReference(
					mode === "effects" ? `${mode}:${primordials}` : mode,
					() =>
						nodeReferenceOutput(["--expose-gc", fixture], {
							env: { ...process.env, ...env },
							timeout: 15000,
						}),
				);
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const invocation = resolveHarnessExecutionInvocation(target);
					const run = spawnSync(invocation.executable, invocation.args, {
						encoding: "utf8",
						timeout: 60000,
						env: { ...process.env, ...env, ...STRESS_ENV },
					});
					const context = `${primordials} ${backend} ${mode}`;
					expect(run.status, `${context}: ${run.stderr}`).toBe(0);
					expect(run.stdout, context).toBe(expected);
				}
			}
		},
		600000,
	);
});
