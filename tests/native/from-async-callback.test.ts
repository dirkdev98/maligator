import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/from-async-callback.js";
const referenceOutput = cacheNodeReference((kind: string) =>
	oracle(fixture, { FROM_ASYNC_KIND: kind }),
);
const outDir = mkdtempSync(join(tmpdir(), "mal-from-async-callback-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
function oracle(fixture: string, env: NodeJS.ProcessEnv, realms = false) {
	const output = nodeReferenceOutput(
		[
			"--expose-gc",
			"-e",
			`${realms ? 'globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")}}};' : ""}require("node:vm").runInThisContext(require("node:fs").readFileSync(${JSON.stringify(fixture)},"utf8"));`,
		],
		{ timeout: 10_000, env: { ...process.env, ...env } },
	);
	expect(output.trim()).not.toBe("");
	expect(output).not.toContain("FAIL");
	return output;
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
describe("retained Array.fromAsync callback contracts", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves mapper state across awaits and setup collection under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `from-async-callback-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: true },
				}),
			});
			for (const kind of [
				"sync",
				"async",
				"arrayLike",
				"reentry",
				"abrupt",
				"freshErrors",
				"closeOrder",
				"closeAbrupt",
				"proxyResult",
				"acquisition",
				"fallbacks",
			] as const) {
				const env = { FROM_ASYNC_KIND: kind };
				// GetIteratorFromMethod reads next once; Node 26 reads twice on the sync path.
				// AsyncIteratorClose preserves a mapper rejection even when return throws; Node 26 leaves it pending.
				const expected =
					kind === "sync"
						? "sync 10 14 18 async,sync,next-get,construct,next0,map0,await0,next1,map1,await1,next2,map2,await2,next3\n"
						: kind === "abrupt"
							? "abrupt 2\n"
							: kind === "closeAbrupt"
								? "closeAbrupt 6 3 1\n"
								: kind === "closeOrder"
									? "closeOrder 3\n"
									: referenceOutput(kind);
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const)
					observe(target, expected, env, `${primordials} ${kind} ${backend}`);
			}
		},
	);
	it("retains owned foreign mapper identity across awaits and runtime compilation", () => {
		const fixture = "tests/local/from-async-callback-realms.js";
		const expected = oracle(fixture, {}, true);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				compiled,
				name: `from-async-callback-realms-${compiled}`,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: true, realms: true },
				}),
			});
			observe(
				built.binaryPath,
				expected,
				{ MAL_TEST262: "1" },
				`realms compiled=${compiled}`,
			);
		}
	});
	it.each([true, false])(
		"uses Number indices, proxy definitions, and an awaited safe-index close (compiled=%s)",
		(compiled) => {
			const built = buildNativeBinaryResult({
				fixture: "tests/local/from-async-boundaries.js",
				mainFile: "tests/fixtures/from-async-boundaries/main.c",
				entryGoal: "script",
				entryStrict: false,
				name: `from-async-boundaries-${compiled}`,
				compiled,
				outDir,
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: false, realms: false },
				}),
			});
			const invocation = resolveHarnessExecutionInvocation(built.binaryPath);
			const run = spawnSync(invocation.executable, invocation.args, {
				encoding: "utf8",
				timeout: 60_000,
				env: { ...process.env, ...STRESS_ENV },
			});
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("from-async-boundaries PASS\n");
		},
	);
});
