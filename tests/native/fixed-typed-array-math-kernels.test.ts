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

const fixture = "tests/local/fixed-typed-array-math-kernels.js";
const referenceOutput = cacheNodeReference((mode: string) =>
	nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, TYPED_MATH_KERNEL: mode, MAL_HOST_GC: "1" },
		timeout: 15000,
	}),
);
const outDir = mkdtempSync(join(tmpdir(), "mal-typed-math-kernels-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("numeric kernels and variadic Math functions in TypedArray loops", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves kernel edge values, variadic coercions and overlapping views with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-math-kernels-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"integer",
				"half",
				"power",
				"angle",
				"norm",
				"limits",
				"missing",
				"fallback",
			]) {
				const env = {
					TYPED_MATH_KERNEL: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected = referenceOutput(mode);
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
