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

const fixture = "tests/local/from-entries-borrowed-pairs.js";
const referenceOutput = cacheNodeReference((kind: string) =>
	oracle(fixture, { FROM_ENTRIES_KIND: kind }),
);

const outDir = mkdtempSync(join(tmpdir(), "mal-from-entries-pairs-"));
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
describe("Object.fromEntries entry pairs", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves live cursor, coercion and abrupt behavior under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `from-entries-pairs-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: true },
				}),
			});
			for (const kind of [
				"map",
				"set",
				"array",
				"mutation",
				"abrupt",
				"fallbacks",
			] as const) {
				const env = { FROM_ENTRIES_KIND: kind };
				// IteratorStepValue abrupt completion never closes; Node incorrectly closes this case.
				const expected = kind === "abrupt" ? "abrupt 1 1\n" : referenceOutput(kind);
				for (const [backend, binary] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const)
					observe(binary, expected, env, `${primordials} ${kind} ${backend}`);
			}
		},
		600_000,
	);
	it("retains result realms with foreign iterators and borrowed builtin methods", () => {
		const fixture = "tests/local/from-entries-borrowed-pairs-realms.js";
		const expected = oracle(fixture, {}, true);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `from-entries-pairs-realms-${compiled}`,
				compiled,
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
