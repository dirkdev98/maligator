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
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/fixed-typed-array-math.js";
function runReference(mode: string, primordials?: "mutable" | "locked") {
	return nodeReferenceOutput(["--expose-gc", fixture], {
		env: {
			...process.env,
			TYPED_MATH_KIND: mode,
			MAL_PRIMORDIALS: primordials,
			MAL_HOST_GC: "1",
		},
		timeout: 15000,
	});
}
const referenceOutput = cacheNodeReference(runReference);

const outDir = mkdtempSync(join(tmpdir(), "mal-typed-math-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("Math functions in TypedArray loops", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves Math edge values, ordered overlap, coercions and replacement with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-math-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"rounding",
				"minmax",
				"absolute",
				"clamp",
				"roots",
				"descending",
				"transcendental",
				"fallback",
				"effects",
			]) {
				const env = {
					TYPED_MATH_KIND: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected =
					mode === "effects" ? runReference(mode, primordials) : referenceOutput(mode);
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					expect(
						runToStdout(target, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60000 }),
						`${primordials} ${backend} ${mode}`,
					).toBe(expected);
				}
			}
		},
		600000,
	);
});
