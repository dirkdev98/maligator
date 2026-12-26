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
const fixture = "tests/local/property-read-wide.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-property-wide-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("wide property reads over ordinary and callable own slots", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves wide references and reads that collect with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `property-wide-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"object",
				"frozen",
				"prototype",
				"function",
				"bound",
				"native",
				"polymorphic",
				"inherited",
				"fallback",
			]) {
				const env = {
					PROPERTY_WIDE_MODE: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected = nodeReference(mode, () =>
					nodeReferenceOutput(["--expose-gc", fixture], {
						env: { ...process.env, PROPERTY_WIDE_MODE: mode, MAL_HOST_GC: "1" },
						timeout: 15000,
					}),
				);
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const invocation = resolveHarnessExecutionInvocation(target);
					const result = spawnSync(invocation.executable, invocation.args, {
						encoding: "utf8",
						timeout: 60000,
						env: { ...process.env, ...env, ...STRESS_ENV },
					});
					const context = `${primordials} ${backend} ${mode}`;
					expect(result.status, `${context}: ${result.stderr}`).toBe(0);
					expect(result.stdout, context).toBe(expected);
				}
			}
		},
		600000,
	);
});
