import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	runToStdout,
	resolveHarnessExecutionInvocation,
	HOST_MAIN,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const fixture = "tests/local/string-span-pad.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-span-pad-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("pad output from rooted string spans", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves target/filler conversion, output, escapes and fallback under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `span-pad-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			});
			for (const mode of ["range", "split", "regexp", "nested", "fallback"]) {
				const env = {
					SPAN_PAD_MODE: mode,
					SPAN_PAD_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected = nodeReferenceOutput(["--expose-gc", fixture], {
					timeout: 10000,
					env: { ...process.env, ...env },
				});
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const context = `${primordials} ${mode} ${backend}`;
					const invocation = resolveHarnessExecutionInvocation(target);
					const result = spawnSync(invocation.executable, [...invocation.args], {
						encoding: "utf8",
						timeout: 60000,
						env: { ...process.env, ...env, ...STRESS_ENV, MAL_PERF_STATS: "1" },
					});
					expect(result.status, `${context}: ${result.error ?? result.stderr}`).toBe(0);
					expect(result.stdout, context).toBe(expected);
					if (backend !== "compiled" || mode === "fallback") continue;
					const counts = result.stderr.match(
						/\[perf-string-span-pad-stats\] start=(\d+) end=(\d+)/,
					);
					expect(counts, `${context}: ${result.stderr}`).not.toBeNull();
					for (const value of counts!.slice(1))
						expectMissingOptimization(
							"retain string spans across builtin operations",
							() => {
								expect(Number(value), `${context}: ${counts![0]}`).toBeGreaterThan(0);
							},
						);
				}
			}
		},
		600000,
	);
	it("preserves foreign pad error realms and captured callees", () => {
		const fixture = "tests/local/string-span-pad-realms.js";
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
				name: `span-pad-realms-${compiled}`,
				compiled,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: false, realms: true },
				}),
			});
			expect(
				runToStdout(built.binaryPath, {
					env: { ...STRESS_ENV, MAL_TEST262: "1", MAL_HOST_GC: "1" },
					timeoutMs: 60000,
				}),
				`foreign pad compiled=${compiled}`,
			).toBe(expected);
		}
	}, 600000);
	it("preserves repeat suppression ownership through native and direct allocating entries", () => {
		const built = buildNativeBinaryResult({
			fixture: "tests/local/fibertest_stub.js",
			name: "string-repeat-frames",
			outDir,
			mainFile: "tests/fixtures/string-repeat-frames/main.c",
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		});
		// Collection counters are opt-in even when stress forces collection.
		expect(
			runToStdout(built.binaryPath, {
				env: { ...STRESS_ENV, MAL_GC_STATS: "1" },
				timeoutMs: 60000,
			}),
		).toBe("string-repeat-frames PASS\n");
	}, 600000);
});
