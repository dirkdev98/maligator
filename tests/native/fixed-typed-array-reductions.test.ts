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

const fixture = "tests/local/fixed-typed-array-reductions.js";
const referenceOutput = cacheNodeReference((mode: string) =>
	nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, TYPED_REDUCTION_KIND: mode, MAL_HOST_GC: "1" },
		timeout: 15000,
	}),
);
const outDir = mkdtempSync(join(tmpdir(), "mal-typed-reductions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("read-only and larger TypedArray loops", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves reductions, view bounds, alias order and immutable buffers under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-reductions-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["reduce", "wide", "lanes", "fallback", "immutable"]) {
				const env = {
					TYPED_REDUCTION_KIND: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected =
					mode === "immutable"
						? '["immutable",["immutable PASS"]]\n'
						: referenceOutput(mode);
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
