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

const outDir = mkdtempSync(join(tmpdir(), "mal-spread-and-yield-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["locked", "mutable"] as const)("with %s primordials", (primordials) => {
	describe.each(["array-literal-spread", "generator-suspended-values"])("%s", (name) => {
		const fixture = `tests/local/${name}.mjs`;
		let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
		beforeAll(() => {
			pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `${name}-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
		});

		it("agrees with Node compiled, under GC stress and interpreted", () => {
			const expected = nodeReferenceOutput([fixture]).trim();
			expect(runToStdout(pair.compiled).trim()).toBe(expected);
			expect(runToStdout(pair.compiled, { env: STRESS_ENV }).trim()).toBe(expected);
			expect(runToStdout(pair.interpreted).trim()).toBe(expected);
		});

		it.runIf(primordials === "mutable")("observes a patched prototype", () => {
			const env = { PATCH_PRIMORDIALS: "1" };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			}).trim();
			expect(runToStdout(pair.compiled, { env }).trim()).toBe(expected);
			expect(runToStdout(pair.interpreted, { env }).trim()).toBe(expected);
		});
	});
});
