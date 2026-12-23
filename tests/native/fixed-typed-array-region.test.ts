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

const fixture = "tests/local/fixed-typed-array-region.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fixed-typed-array-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("TypedArray loops over strided and overlapping views", () => {
	it.each(["mutable", "locked"] as const)(
		"retains strided interleaved windows, overlap and exact overshoot with %s primordials",
		(primordials) => {
			const strideFixture = "tests/local/fixed-typed-array-stride.js";
			const pair = buildBackendPairFromOneProgramImage({
				fixture: strideFixture,
				name: `fixed-stride-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["three", "four", "edges", "overshoot"]) {
				const env = { TYPED_STRIDE_KIND: mode, MAL_HOST_GC: "1" };
				const expected = nodeReferenceOutput([strideFixture], {
					env: { ...process.env, ...env },
				});
				expect(runToStdout(pair.compiled, { env, timeoutMs: 60000 })).toBe(expected);
				for (const binary of [pair.compiled, pair.interpreted])
					expect(
						runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60000 }),
					).toBe(expected);
			}
		},
		600000,
	);
	it.each(["mutable", "locked"] as const)(
		"preserves numeric conversions, mixed overlap, coercions, detachment, and polled state under %s primordials",
		(primordials) => {
			const expected = nodeReferenceOutput([fixture], { env: process.env });
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `fixed-typed-array-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, {
							env: { MAL_HOST_GC: "1", ...stress },
							timeoutMs: 60_000,
						}),
					).toBe(expected);
		},
		600_000,
	);
});
