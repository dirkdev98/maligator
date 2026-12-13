import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertPassLine,
	buildNativeBinary,
	HOST_MAIN,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-map-get-set-cache-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const fixture = "tests/local/map-get-set-cache.js";

function run(binary: string, env: NodeJS.ProcessEnv = {}): string {
	const result = spawnSync(binary, [], {
		env: { ...process.env, MAL_HOST_GC: "1", ...env },
		encoding: "utf-8",
		timeout: 60_000,
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr || result.stdout).toBe(0);
	assertPassLine(result.stdout, "map-get-set-cache");
	return result.stderr;
}

function perfField(stderr: string, field: string): number {
	return Number(stderr.match(new RegExp(`(?:^|\\s)${field}=([0-9]+)`))?.[1] ?? -1);
}

describe("Map get-to-set entry reuse", () => {
	let binary: string;
	let instrumented: string;

	beforeAll(() => {
		binary = buildNativeBinary({ fixture, name: "map-get-set-cache", outDir });
		instrumented = buildNativeBinary({
			fixture,
			name: "map-get-set-cache-perf",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
	}, 600_000);

	it("preserves Map semantics through invalidation and rehash", () => {
		run(binary);
	});

	it("survives GC stress and verification", () => {
		run(binary, STRESS_ENV);
	});

	it("accounts for cache checks and reuses entries across interleaved owners", () => {
		const stderr = run(instrumented, { MAL_PERF_STATS: "1" });
		expect(stderr).toContain("[perf-map-stats]");
		const checks = perfField(stderr, "get_set_cache_checks");
		const hits = perfField(stderr, "get_set_cache_hits");
		const misses = perfField(stderr, "get_set_cache_misses");
		expect(checks).toBe(1948);
		expect(hits + misses).toBe(checks);
		expect(hits).toBeGreaterThanOrEqual((2 + 3 + 8) * 64);
		expect(misses).toBeGreaterThanOrEqual((2 + 3 + 8) * 64);
	});
});

it("reads the current value of repeated mixed keys through the entry hint", () => {
	const fixture = "tests/local/map-hinted-reads.js";
	const rounds = 64;
	const binary = buildNativeBinary({
		fixture,
		name: "map-hinted-reads",
		outDir,
		mainFile: HOST_MAIN,
		toolchainBridge: false,
		production: true,
		config: resolveBuildConfig({}),
		environment: { ...process.env, MAL_PERF_STATS: "1" },
	});
	const args = [String(rounds)];
	const expected = nodeReferenceOutput([fixture, ...args]);
	const result = spawnSync(binary, args, {
		env: { ...process.env, MAL_PERF_STATS: "1" },
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(expected);
	expect(perfField(result.stderr, "direct_hint_gets")).toBeGreaterThan(0);
}, 600_000);
