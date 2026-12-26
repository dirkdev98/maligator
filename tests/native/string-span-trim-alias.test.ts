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
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();
const outDir = mkdtempSync(join(tmpdir(), "mal-trim-alias-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
function run(target: string, env: NodeJS.ProcessEnv): string {
	return runToStdout(target, {
		env: { ...env, ...STRESS_ENV, MAL_HOST_GC: "1" },
		timeoutMs: 60000,
	});
}
describe("trim aliases and ignored arguments", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves alias identity, argument effects and nested substrings under %s primordials",
		(primordials) => {
			const fixture = "tests/local/string-span-trim-alias.js";
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `trim-alias-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"left",
				"right",
				"many",
				"range",
				"split",
				"regexp",
				"fallback",
			]) {
				const env = { TRIM_ALIAS_MODE: mode, TRIM_ALIAS_PRIMORDIALS: primordials };
				const expected = nodeReference(
					mode === "fallback" ? `${mode}:${primordials}` : mode,
					() =>
						nodeReferenceOutput(["--expose-gc", fixture], {
							timeout: 10000,
							env: { ...process.env, ...env },
						}),
				);
				for (const [backend, binary] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					expect(run(binary, env), `${primordials} ${mode} ${backend}`).toBe(expected);
				}
			}
		},
		600000,
	);
});
