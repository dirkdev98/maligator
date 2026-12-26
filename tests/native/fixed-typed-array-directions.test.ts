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

const fixture = "tests/local/fixed-typed-array-directions.js";
const referenceOutput = cacheNodeReference((mode: string) =>
	nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, TYPED_DIRECTION_KIND: mode, MAL_HOST_GC: "1" },
	}),
);
const outDir = mkdtempSync(join(tmpdir(), "mal-typed-directions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("TypedArray loops in both directions", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves descending and inclusive ranges, aliasing and mixed inputs under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-directions-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["reverse", "inclusive", "stride", "fallback"]) {
				const env = { MAL_HOST_GC: "1", TYPED_DIRECTION_KIND: mode };
				const expected = referenceOutput(mode);
				for (const target of [pair.compiled, pair.interpreted])
					expect(
						runToStdout(target, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60000 }),
					).toBe(expected);
				expect(runToStdout(pair.compiled, { env, timeoutMs: 60000 })).toBe(expected);
			}
		},
		600000,
	);
});
