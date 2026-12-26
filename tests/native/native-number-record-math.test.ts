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
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/native-number-record-math.js";
function runReference(mode: string, primordials?: "mutable" | "locked") {
	return nodeReferenceOutput(["--expose-gc", fixture], {
		env: {
			...process.env,
			RECORD_MATH_MODE: mode,
			MAL_PRIMORDIALS: primordials,
			MAL_HOST_GC: "1",
		},
		timeout: 15000,
	});
}
const referenceOutput = cacheNodeReference(runReference);

const outDir = mkdtempSync(join(tmpdir(), "mal-record-math-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("numeric record fields updated through Math calls", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves field values, coercion effects and shape fallback with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `record-math-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"clamp",
				"round",
				"vector",
				"integer",
				"missing",
				"interleaved",
				"fallback",
				"effects",
			]) {
				const env = {
					RECORD_MATH_MODE: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected =
					mode === "effects" ? runReference(mode, primordials) : referenceOutput(mode);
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
