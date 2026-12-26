import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();
const outDir = mkdtempSync(join(tmpdir(), "mal-span-identity-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
function run(target: string, env: NodeJS.ProcessEnv): string {
	return runToStdout(target, {
		env: { ...env, ...STRESS_ENV, MAL_HOST_GC: "1" },
		timeoutMs: 60000,
	});
}
describe("String toString and valueOf on substrings", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves primitive identity, argument effects and nested substrings under %s primordials",
		(primordials) => {
			const fixture = "tests/local/string-span-identity.js";
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `span-identity-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"toString",
				"valueOf",
				"range",
				"split",
				"regexp",
				"fallback",
			]) {
				const env = { SPAN_IDENTITY_MODE: mode, SPAN_IDENTITY_PRIMORDIALS: primordials };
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
	it("preserves foreign identity methods and wrapper versus incompatible receiver brands", () => {
		const fixture = "tests/local/string-span-identity-realms.js";
		const expected = nodeReferenceOutput(
			[
				"--expose-gc",
				"-e",
				`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")}}};require("node:vm").runInThisContext(require("node:fs").readFileSync(${JSON.stringify(fixture)},"utf8"));`,
			],
			{ timeout: 10000 },
		);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture,
				name: `span-identity-realms-${compiled}`,
				compiled,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: false, realms: true },
				}),
			});
			expect(
				run(built.binaryPath, { MAL_TEST262: "1" }),
				`realms compiled=${compiled}`,
			).toBe(expected);
		}
	}, 600000);
});
