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

const fixture = "tests/local/functional-replacer-callback.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-functional-replacer-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
function nodeOracle(path: string, env: NodeJS.ProcessEnv = {}, realms = false) {
	return nodeReferenceOutput(
		[
			"-e",
			`${realms ? 'globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")};}};' : ""}require("node:vm").runInThisContext(require("node:fs").readFileSync(${JSON.stringify(path)},"utf8"),{filename:${JSON.stringify(path)}});`,
		],
		{ env: { ...process.env, ...env } },
	);
}

describe("functional replacer callbacks", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves captures, custom dispatch, roots and callback effects under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `functional-replacer-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: true, realms: true },
				}),
			});
			for (const kind of [
				"string",
				"regexp",
				"custom",
				"overlap",
				"reentry",
				"fallbacks",
			]) {
				const env = { REPLACER_KIND: kind, MAL_HOST_GC: "1" };
				// @@replace reads flags before exec; Node 24 lacks that step on custom receivers.
				const expected =
					kind === "custom"
						? "custom AB flags|exec0|exec1|exec2|capture|replace0:undefined:CAP|get primitive0|replace1:after:undefined|get primitive1\n"
						: kind === "overlap"
							? "overlap aB b1,coerceb1,a0,coercea0\n"
							: nodeOracle(fixture, env);
				expect(
					runToStdout(pair.compiled, { env, timeoutMs: 60_000 }),
					`${kind} compiled`,
				).toBe(expected);
				for (const binary of [pair.compiled, pair.interpreted])
					expect(
						runToStdout(binary, {
							env: { ...env, ...STRESS_ENV },
							timeoutMs: 60_000,
						}),
					).toBe(expected);
			}
		},
	);

	it("passes replacer arguments to a callback that is also the enclosing Array callback", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "functional-replacer-typed-context",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: true },
			}),
		});
		const env = { REPLACER_KIND: "arity", MAL_HOST_GC: "1" };
		const expected = nodeOracle(fixture, env);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(
				runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60_000 }),
			).toBe(expected);
	});

	it("keeps callback and result realms with callbacks from another realm", () => {
		const realmFixture = "tests/local/functional-replacer-realms.js";
		const expected = nodeOracle(realmFixture, {}, true);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture: realmFixture,
				entryGoal: "script",
				entryStrict: false,
				name: `functional-replacer-realms-${compiled}`,
				compiled,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: true, realms: true },
				}),
			});
			expect(
				runToStdout(built.binaryPath, {
					env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...STRESS_ENV },
					timeoutMs: 60_000,
				}),
			).toBe(expected);
		}
	});
});
