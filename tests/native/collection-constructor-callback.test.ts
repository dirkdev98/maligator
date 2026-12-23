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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-collection-constructors-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
function oracle(fixture: string, env: NodeJS.ProcessEnv, realms = false) {
	return nodeReferenceOutput(
		[
			"--expose-gc",
			"-e",
			`${realms ? 'globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")}}};' : ""}require("node:vm").runInThisContext(require("node:fs").readFileSync(${JSON.stringify(fixture)},"utf8"));`,
		],
		{ timeout: 10_000, env: { ...process.env, ...env } },
	);
}
function observe(
	binary: string,
	expected: string,
	env: NodeJS.ProcessEnv,
	context: string,
) {
	expect(
		runToStdout(binary, {
			env: { ...env, ...STRESS_ENV, MAL_HOST_GC: "1" },
			timeoutMs: 60_000,
		}),
		context,
	).toBe(expected);
}
describe("rooted collection constructor callback contracts", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves acquisition, close and captured adders under %s primordials",
		(primordials) => {
			const fixture = "tests/local/collection-constructor-callback.js";
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `collection-constructors-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: true },
				}),
			});
			for (const kind of [
				"map",
				"weakMap",
				"set",
				"weakSet",
				"pairs",
				"abrupt",
				"fallbacks",
				"outer",
				"acquisition",
			] as const) {
				const env = { CONSTRUCTOR_KIND: kind };
				const expected = oracle(fixture, env);
				for (const [backend, binary] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					observe(binary, expected, env, `${primordials} ${kind} ${backend}`);
				}
			}
		},
		600_000,
	);
	it.each(["mutable", "locked"] as const)(
		"preserves captured adder and iterator realms under %s primordials",
		(primordials) => {
			const fixture = "tests/local/collection-constructor-realms.js";
			const expected = oracle(fixture, {}, true);
			for (const compiled of [true, false]) {
				const built = buildNativeBinaryResult({
					fixture,
					entryGoal: "script",
					entryStrict: false,
					name: `collection-constructor-realms-${primordials}-${compiled}`,
					compiled,
					outDir,
					mainFile: "runtime/test262_main.c",
					config: resolveBuildConfig({
						engine: { primordials, eval: false, realms: true },
					}),
				});
				observe(
					built.binaryPath,
					expected,
					{ MAL_TEST262: "1" },
					`realms ${primordials} compiled=${compiled}`,
				);
			}
		},
		600_000,
	);
});
