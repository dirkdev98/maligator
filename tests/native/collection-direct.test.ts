import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/collection-direct.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-collection-direct-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function field(line: string, name: string): number {
	return Number(line.match(new RegExp(`(?:^|\\s)${name}=([0-9]+)`))?.[1] ?? 0);
}

describe("guarded direct Map and Set dispatch", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "collection-direct",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves collection semantics and guarded fallbacks", () => {
		assertPassLine(runToStdout(compiled), "collection-direct");
	});

	it("keeps directly stored keys and values live under GC stress", () => {
		assertPassLine(runToStdout(compiled, { env: STRESS_ENV }), "collection-direct");
	});

	it("preserves exact collection leaves in the portable interpreter", () => {
		assertPassLine(runToStdout(interpreted), "collection-direct");
		assertPassLine(runToStdout(interpreted, { env: STRESS_ENV }), "collection-direct");
	});

	it("takes each direct path while retaining generic misses", () => {
		const result = spawnSync(compiled, [], {
			env: { ...process.env, MAL_HOST_GC: "1", MAL_PERF_STATS: "1" },
			encoding: "utf-8",
		});
		expect(result.status, result.stderr || result.stdout).toBe(0);
		assertPassLine(result.stdout, "collection-direct");
		const line = result.stderr
			.split("\n")
			.find((candidate) => candidate.startsWith("[perf-map-stats]"));
		expect(line).toBeDefined();
		expectMissingOptimization("call collection methods without the generic entry", () => {
			for (const name of [
				"direct_get_hits",
				"direct_set_hits",
				"direct_map_has_hits",
				"direct_map_delete_hits",
				"direct_add_hits",
				"direct_set_has_hits",
				"direct_set_delete_hits",
				"direct_fallbacks",
				"entry_pair_hits",
				"entry_pair_fallbacks",
			]) {
				expect(field(line ?? "", name), name).toBeGreaterThan(0);
			}
		});
		const icLine = result.stderr
			.split("\n")
			.find((candidate) => candidate.startsWith("[perf-ic-stats]"));
		expect(icLine).toBeDefined();
		expect(field(icLine ?? "", "load_collection_size_hits")).toBeGreaterThan(0);
	});

	it("keeps small Map sets exact for canonical, identity and mixed keys", () => {
		const smallFixture = "tests/local/map-small-set.js";
		const pair = buildBackendPairFromOneProgramImage({
			fixture: smallFixture,
			name: "map-small-set",
			outDir,
		});
		const expected = nodeReferenceOutput([smallFixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	}, 600_000);
});

it("dispatches the intrinsic returned by a collection method getter", () => {
	const fixture = "tests/local/collection-method-getter.js";
	const rounds = 31;
	const args = [String(rounds)];
	const env = { ...process.env, MAL_PERF_STATS: "1" };
	const binary = buildNativeBinary({
		fixture,
		name: "collection-method-getter",
		outDir,
		mainFile: HOST_MAIN,
		toolchainBridge: false,
		production: true,
		config: resolveBuildConfig({}),
		environment: env,
	});
	const expected = nodeReferenceOutput([fixture, ...args]);
	const result = spawnSync(binary, args, { env, encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(expected);
	expectMissingOptimization("call collection methods without the generic entry", () => {
		expect(field(result.stderr, "loaded_method_hits")).toBeGreaterThanOrEqual(rounds);
	});
}, 600_000);
