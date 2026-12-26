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
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/forwarded-from-mapper.js";
const referenceOutput = cacheNodeReference((kind: string) =>
	nodeOracle(fixture, { FROM_KIND: kind, MAL_HOST_GC: "1" }),
);

const outDir = mkdtempSync(join(tmpdir(), "mal-forwarded-from-"));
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

describe("forwarded from mappers", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves iterator, constructor, conversion and callback ordering under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `forwarded-from-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: true, realms: true },
				}),
			});
			for (const kind of [
				"array-iter",
				"array-like",
				"typed-iter",
				"typed-like",
				"reentry",
				"fallbacks",
			]) {
				const env = { FROM_KIND: kind, MAL_HOST_GC: "1" };
				const expected = referenceOutput(kind);
				expect(
					runToStdout(pair.compiled, { env, timeoutMs: 60_000 }),
					`${kind} compiled`,
				).toBe(expected);
				for (const [backend, binary] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const context = `forwarded-from ${primordials} ${kind} ${backend} GC stress`;
					try {
						expect(
							runToStdout(binary, {
								env: { ...env, ...STRESS_ENV },
								timeoutMs: 60_000,
							}),
							context,
						).toBe(expected);
					} catch (cause) {
						process.stderr.write(`[native] ${context} failed\n`);
						throw new Error(`${context} failed`, { cause });
					}
				}
			}
		},
	);

	it("passes two arguments to a mapper that is also the enclosing forEach callback", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "forwarded-from-typed-context",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: true },
			}),
		});
		const env = { FROM_KIND: "arity", MAL_HOST_GC: "1" };
		const expected = nodeOracle(fixture, env);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(
				runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60_000 }),
			).toBe(expected);
	});

	it("keeps callback and result realms with callbacks from another realm", () => {
		const realmFixture = "tests/local/forwarded-from-realms.js";
		const expected = nodeOracle(realmFixture, {}, true);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture: realmFixture,
				entryGoal: "script",
				entryStrict: false,
				name: `forwarded-from-realms-${compiled}`,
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
