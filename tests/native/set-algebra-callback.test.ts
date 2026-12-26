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
const outDir = mkdtempSync(join(tmpdir(), "mal-set-algebra-callback-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
function oracle(fixture: string, env: NodeJS.ProcessEnv, realms = false) {
	return nodeReferenceOutput(
		[
			"--expose-gc",
			"-e",
			`${realms ? 'globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")}}};' : ""}require("node:vm").runInThisContext(require("node:fs").readFileSync(${JSON.stringify(fixture)},"utf8"));`,
		],
		{ env: { ...process.env, ...env } },
	);
}
function observe(
	target: string,
	expected: string,
	env: NodeJS.ProcessEnv,
	context: string,
) {
	expect(
		runToStdout(target, {
			env: { ...env, ...STRESS_ENV, MAL_HOST_GC: "1" },
			timeoutMs: 60_000,
		}),
		context,
	).toBe(expected);
}
describe("captured Set algebra has callback contracts", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves acquisition and per-method traversal under %s primordials",
		(primordials) => {
			const fixture = "tests/local/set-algebra-callback.js";
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `set-algebra-callback-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: true },
				}),
			});
			for (const kind of [
				"intersection",
				"difference",
				"isSubsetOf",
				"isDisjointFrom",
				"keys",
				"values",
				"abrupt",
				"acquisition",
				"fallbacks",
				"outer",
			] as const) {
				const env = { SET_ALGEBRA_KIND: kind };
				const expected = nodeReference(kind, () => oracle(fixture, env));
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const)
					observe(target, expected, env, `${primordials} ${kind} ${backend}`);
			}
		},
		600_000,
	);
	it("preserves borrowed builtin result realms and custom/native callback error realms", () => {
		const fixture = "tests/local/set-algebra-callback-realms.js";
		const expected = oracle(fixture, {}, true);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				compiled,
				name: `set-algebra-callback-realms-${compiled}`,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: false, realms: true },
				}),
			});
			observe(
				built.binaryPath,
				expected,
				{ MAL_TEST262: "1" },
				`realms compiled=${compiled}`,
			);
		}
	}, 600_000);
});
