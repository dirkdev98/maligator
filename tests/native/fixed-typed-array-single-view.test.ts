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

const fixture = "tests/local/fixed-typed-array-single-view.js";
const referenceOutput = cacheNodeReference((mode: string) =>
	nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, TYPED_SINGLE_KIND: mode, MAL_HOST_GC: "1" },
	}),
);
const outDir = mkdtempSync(join(tmpdir(), "mal-typed-single-view-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("TypedArray loops with two accesses", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves single-view updates, copies, aliasing and mixed inputs under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-single-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["inplace", "copy", "shift", "fallback"]) {
				const env = { MAL_HOST_GC: "1", TYPED_SINGLE_KIND: mode };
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

it("preserves Atomics.wait and notify results in Int32Array loops", () => {
	const fixture = "tests/local/waitable-typed-array-region.mjs";
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "waitable-typed-array-region",
		outDir,
		mainFile: HOST_MAIN,
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
	});
	for (const operation of ["wait", "notify"]) {
		const env = { ATOMIC_REGION: operation };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env }), operation).toBe(expected);
	}
});
