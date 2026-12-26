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

const fixture = "tests/local/retained-iterator-callback.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-retained-iterator-callback-"));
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

describe("retained lazy Iterator callback contracts", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves retained captures, abrupt completion and roots under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `retained-iterator-callback-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: true },
				}),
			});
			for (const kind of [
				"map",
				"filter",
				"flatMap",
				"abrupt",
				"reentry",
				"roots",
				"fallbacks",
			]) {
				const env = { ITERATOR_LAZY_KIND: kind, MAL_HOST_GC: "1" };
				// Node24 lacks Iterator.concat; this mode asserts the native concat/GC contract itself.
				const expected =
					kind === "roots"
						? "roots retained\n"
						: nodeReference(kind, () => nodeOracle(fixture, env));
				expect(
					runToStdout(pair.compiled, { env, timeoutMs: 60_000 }),
					`${primordials} ${kind}`,
				).toBe(expected);
				for (const [backend, binary] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const context = `retained-iterator ${primordials} ${kind} ${backend} GC stress`;
					try {
						expect(
							runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60_000 }),
							context,
						).toBe(expected);
					} catch (cause) {
						process.stderr.write(`[native] ${context} failed\n`);
						throw new Error(context, { cause });
					}
				}
			}
		},
	);
	it("resumes a lazy callback after the enclosing map that shares it has returned", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "retained-iterator-typed-context",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: true },
			}),
		});
		const env = { ITERATOR_LAZY_KIND: "arity", MAL_HOST_GC: "1" };
		const expected = nodeOracle(fixture, env);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(
				runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60_000 }),
			).toBe(expected);
	});
	it("retains callbacks from another realm", () => {
		const realmFixture = "tests/local/retained-iterator-callback-realms.js";
		const expected = nodeOracle(realmFixture, {}, true);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture: realmFixture,
				entryGoal: "script",
				entryStrict: false,
				name: `retained-iterator-realms-${compiled}`,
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
	it.each([true, false])(
		"uses Number counters and stable IDs across relocation (compiled=%s)",
		(compiled) => {
			const built = buildNativeBinaryResult({
				fixture: "tests/local/iterator-callback-boundaries.js",
				mainFile: "tests/fixtures/iterator-callback-boundaries/main.c",
				name: `iterator-callback-boundaries-${compiled}`,
				compiled,
				outDir,
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: false, realms: false },
				}),
			});
			expect(runToStdout(built.binaryPath, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				"iterator-callback-boundaries PASS\n",
			);
		},
	);
});
