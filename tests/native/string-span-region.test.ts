import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-span-region.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-span-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("composable string spans", () => {
	it("retains captured character method realms during coercing fallback", () => {
		const realmFixture = "tests/local/string-span-code-points-realms.js";
		const expected = nodeReferenceOutput([
			"-e",
			`globalThis.$262 = { createRealm() { return { global: require("node:vm").runInNewContext("globalThis") }; } }; require(${JSON.stringify(path.resolve(realmFixture))});`,
		]);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture: realmFixture,
				name: `span-code-points-realms-${compiled}`,
				compiled,
				mainFile: "runtime/test262_main.c",
				outDir,
				config: resolveBuildConfig({ engine: { primordials: "mutable", realms: true } }),
			});
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(built.binaryPath, {
						env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...stress },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
		}
	}, 600_000);
	it.each(["mutable", "locked"] as const)(
		"preserves projections, escaping branches, effects, and rooted sources under %s primordials",
		(primordials) => {
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, MAL_STRING_SPAN_MUTABLE: primordials },
			});
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `string-span-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, {
							env: { MAL_HOST_GC: "1", MAL_STRING_SPAN_MUTABLE: primordials, ...stress },
							timeoutMs: 60_000,
						}),
					).toBe(expected);
			const measured = spawnSync(pair.compiled, [], {
				encoding: "utf8",
				timeout: 60_000,
				env: {
					...process.env,
					MAL_HOST_GC: "1",
					MAL_PERF_STATS: "1",
					MAL_STRING_SPAN_MUTABLE: primordials,
				},
			});
			expect(measured.status, measured.stderr).toBe(0);
			expect(measured.stdout).toBe(expected);
			const stats = measured.stderr.match(
				/\[perf-string-span-stats\] admissions=(\d+) projections=(\d+) materializations=(\d+)/,
			);
			expect(stats).not.toBeNull();
			expectMissingOptimization("retain string spans across builtin operations", () => {
				expect(Number(stats![1])).toBeGreaterThan(0);
				expect(Number(stats![2])).toBeGreaterThan(0);
				expect(Number(stats![3])).toBeGreaterThan(0);
				const characters = measured.stderr.match(
					/\[perf-string-span-character-stats\] reads=(\d+)/,
				);
				expect(characters).not.toBeNull();
				expect(Number(characters![1])).toBeGreaterThan(0);
				const stringCharacters = measured.stderr.match(
					/\[perf-string-span-string-character-stats\] char_at=(\d+) at=(\d+)/,
				);
				expect(stringCharacters).not.toBeNull();
				expect(Number(stringCharacters![1])).toBeGreaterThan(0);
				expect(Number(stringCharacters![2])).toBeGreaterThan(0);
				const codePoints = measured.stderr.match(
					/\[perf-string-span-code-point-stats\] reads=(\d+)/,
				);
				expect(codePoints).not.toBeNull();
				expect(Number(codePoints![1])).toBeGreaterThan(0);
				const nested = measured.stderr.match(
					/\[perf-string-span-nested-stats\] admissions=(\d+)/,
				);
				expect(nested).not.toBeNull();
				expect(Number(nested![1])).toBeGreaterThan(0);
				const deep = measured.stderr.match(
					/\[perf-string-span-deep-stats\] admissions=(\d+)/,
				);
				expect(deep).not.toBeNull();
				expect(Number(deep![1])).toBeGreaterThan(0);
				const searches = measured.stderr.match(
					/\[perf-string-span-search-stats\] index_of=(\d+) includes=(\d+) starts_with=(\d+) ends_with=(\d+)/,
				);
				expect(searches).not.toBeNull();
				for (const count of searches!.slice(1)) expect(Number(count)).toBeGreaterThan(0);
				const searchSources = measured.stderr.match(
					/\[perf-string-span-search-source-stats\] range=(\d+) split=(\d+) regexp=(\d+) nested=(\d+)/,
				);
				expect(searchSources).not.toBeNull();
				for (const [index, family] of ["range", "split", "regexp", "nested"].entries())
					expect(
						Number(searchSources![index + 1]),
						`${family}: ${searchSources![0]}`,
					).toBeGreaterThan(0);
				const substring = measured.stderr.match(
					/\[perf-string-span-substring-stats\] admissions=(\d+)/,
				);
				expect(substring).not.toBeNull();
				expect(Number(substring![1])).toBeGreaterThan(0);
			});
		},
		600_000,
	);
});
