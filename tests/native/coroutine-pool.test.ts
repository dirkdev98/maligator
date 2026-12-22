import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-coroutine-pool-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const expected = ["coroutine-pool PASS"];
const retentionExpected = ["coroutine-pool-retention PASS"];
const fairnessExpected = ["coroutine-pool-fairness PASS"];
const reuseExpected = ["coroutine-buffer-reuse PASS"];
const terminalYieldExpected = ["terminal-yield PASS"];
const hostGc = { MAL_HOST_GC: "1" };

interface CoroutineStats {
	requests: number;
	allocations: number;
	reuses: number;
	releases: number;
	pooled: number;
	dropped: number;
	peakRetainedBytes: number;
}

function runWithStats(binary: string, expectedLines = expected): CoroutineStats {
	const result = spawnSync(binary, [], {
		env: {
			...process.env,
			...hostGc,
			MAL_GC_STATS: "1",
			MAL_COROUTINE_STATS: "1",
		},
		encoding: "utf-8",
		timeout: 20_000,
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr).toBe(0);
	assertExactLines(result.stdout, expectedLines);
	const line = result.stderr
		.split("\n")
		.find((candidate) => candidate.includes("[coroutine-stats]"));
	expect(line).toBeDefined();
	const stat = (field: string): number => {
		const match = line?.match(new RegExp(`${field}=([0-9]+)`));
		expect(match, `missing ${field} in ${line}`).not.toBeNull();
		return Number(match?.[1]);
	};
	return {
		requests: stat("requests"),
		allocations: stat("allocations"),
		reuses: stat("reuses"),
		releases: stat("releases"),
		pooled: stat("pooled"),
		dropped: stat("dropped"),
		peakRetainedBytes: stat("peak_retained_bytes"),
	};
}

function assertBoundedPool(stats: CoroutineStats): void {
	expect(stats.requests).toBe(stats.allocations + stats.reuses);
	expect(stats.releases).toBe(stats.pooled + stats.dropped);
	expect(stats.peakRetainedBytes).toBeLessThanOrEqual(1024 * 1024);
}

describe("pooled suspendable-frame support", () => {
	let compiled: string;
	let interpreted: string;
	let retentionCompiled: string;
	let retentionInterpreted: string;
	let fairnessCompiled: string;
	let fairnessInterpreted: string;
	let reuseCompiled: string;
	let reuseInterpreted: string;
	let terminalYieldCompiled: string;
	let terminalYieldInterpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/coroutine-pool.js",
			name: "coroutine-pool",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/coroutine-pool.js",
			name: "coroutine-pool-ni",
			compiled: false,
			outDir,
		});
		retentionCompiled = buildNativeBinary({
			fixture: "tests/local/coroutine-pool-retention.js",
			name: "coroutine-pool-retention",
			compiled: true,
			outDir,
		});
		retentionInterpreted = buildNativeBinary({
			fixture: "tests/local/coroutine-pool-retention.js",
			name: "coroutine-pool-retention-ni",
			compiled: false,
			outDir,
		});
		fairnessCompiled = buildNativeBinary({
			fixture: "tests/local/coroutine-pool-fairness.js",
			name: "coroutine-pool-fairness",
			compiled: true,
			outDir,
		});
		fairnessInterpreted = buildNativeBinary({
			fixture: "tests/local/coroutine-pool-fairness.js",
			name: "coroutine-pool-fairness-ni",
			compiled: false,
			outDir,
		});
		reuseCompiled = buildNativeBinary({
			fixture: "tests/local/coroutine-buffer-reuse.js",
			name: "coroutine-buffer-reuse",
			compiled: true,
			outDir,
		});
		reuseInterpreted = buildNativeBinary({
			fixture: "tests/local/coroutine-buffer-reuse.js",
			name: "coroutine-buffer-reuse-ni",
			compiled: false,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		terminalYieldCompiled = buildNativeBinary({
			fixture: "tests/local/terminal-yield.js",
			name: "terminal-yield",
			compiled: true,
			outDir,
			evalEnabled: true,
		});
		terminalYieldInterpreted = buildNativeBinary({
			fixture: "tests/local/terminal-yield.js",
			name: "terminal-yield-ni",
			compiled: false,
			outDir,
			evalEnabled: true,
		});
	});

	it.each([
		["compiled", () => reuseCompiled],
		["interpreted", () => reuseInterpreted],
	] as const)(
		"keeps smaller/equal/larger %s reuse prefixes undefined",
		(_name, binary) => {
			assertExactLines(runToStdout(binary(), { env: hostGc }), reuseExpected);
		},
	);

	it.each([
		["compiled", () => reuseCompiled],
		["interpreted", () => reuseInterpreted],
	] as const)("keeps reused %s prefixes undefined under GC stress", (_name, binary) => {
		assertExactLines(
			runToStdout(binary(), { env: { ...hostGc, ...STRESS_ENV } }),
			reuseExpected,
		);
	});

	it("keeps reused prefixes undefined under automatic major GC", () => {
		assertExactLines(
			runToStdout(reuseCompiled, {
				env: {
					...hostGc,
					MAL_GC_THRESHOLD: "262144",
					MAL_GC_VERIFY: "1",
					MAL_GC_MAJOR_EVERY: "1",
				},
			}),
			reuseExpected,
		);
	});

	it("initializes only newly exposed slots", () => {
		const result = spawnSync(reuseInterpreted, [], {
			env: {
				...process.env,
				...hostGc,
				MAL_PERF_STATS: "1",
				MAL_GC_STATS: "1",
				MAL_COROUTINE_STATS: "1",
			},
			encoding: "utf-8",
		});
		expect(result.status, result.stderr).toBe(0);
		assertExactLines(result.stdout, reuseExpected);
		const stat = (field: string): number =>
			Number(result.stderr.match(new RegExp(`${field}=([0-9]+)`))?.[1] ?? -1);
		expectMissingOptimization("pool suspendable-frame buffers", () => {
			expect(stat("reuses")).toBeGreaterThan(0);
			expect(stat("allocation_init_slots")).toBeGreaterThan(0);
			expect(stat("allocation_init_slots")).toBeLessThan(stat("release_clear_slots"));
		});
	});

	it.each([
		["compiled", () => terminalYieldCompiled],
		["interpreted", () => terminalYieldInterpreted],
	] as const)(
		"releases compiler-proven terminal %s frames before GC",
		(_name, binary) => {
			const stats = runWithStats(binary(), terminalYieldExpected);
			assertBoundedPool(stats);
			expect(stats.releases).toBe(stats.requests);
			expectMissingOptimization("pool suspendable-frame buffers", () => {
				expect(stats.peakRetainedBytes).toBeGreaterThan(0);
				expect(stats.reuses).toBeGreaterThanOrEqual(4000);
			});
		},
	);

	it("runs a terminal generator iterator without borrowing a snapshot buffer", () => {
		const fixture = "tests/local/generator-terminal-iterator.mjs";
		const binary = buildNativeBinary({
			fixture,
			name: "generator-terminal-iterator",
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]).trim();
		expect(runWithStats(binary, [expected]).requests).toBe(0);
	});

	it("keeps compact delegated generator snapshots in their owners through early close", () => {
		const fixture = "tests/local/generator-delegated-snapshot.mjs";
		const binary = buildNativeBinary({
			fixture,
			name: "generator-delegated-snapshot",
			mainFile: HOST_MAIN,
			toolchainBridge: false,
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]).trim();
		expect(runWithStats(binary, [expected]).requests).toBe(0);
		assertExactLines(runToStdout(binary, { env: { ...hostGc, ...STRESS_ENV } }), [
			expected,
		]);
	});

	it.each([
		["compiled", () => terminalYieldCompiled],
		["interpreted", () => terminalYieldInterpreted],
	] as const)("preserves terminal-yield %s results under GC stress", (_name, binary) => {
		assertExactLines(runToStdout(binary(), { env: STRESS_ENV }), terminalYieldExpected);
	});

	it("releases an eval-spliced terminal frame under automatic major GC", () => {
		assertExactLines(
			runToStdout(terminalYieldCompiled, {
				env: {
					...hostGc,
					MAL_GC_THRESHOLD: "262144",
					MAL_GC_VERIFY: "1",
					MAL_GC_MAJOR_EVERY: "1",
				},
			}),
			terminalYieldExpected,
		);
	});

	it.each([
		["compiled", () => retentionCompiled],
		["interpreted", () => retentionInterpreted],
	] as const)("reuses a GC-finalized batch of small %s frames", (_name, binary) => {
		const stats = runWithStats(binary(), retentionExpected);
		assertBoundedPool(stats);
		expectMissingOptimization("pool suspendable-frame buffers", () => {
			expect(stats.peakRetainedBytes).toBeGreaterThan(0);
			expect(stats.reuses).toBeGreaterThanOrEqual(4000);
		});
	});

	it.each([
		["compiled", () => fairnessCompiled],
		["interpreted", () => fairnessInterpreted],
	] as const)("fairly admits a later active %s size class", (_name, binary) => {
		const stats = runWithStats(binary(), fairnessExpected);
		assertBoundedPool(stats);
		expectMissingOptimization("pool suspendable-frame buffers", () => {
			expect(stats.peakRetainedBytes).toBeGreaterThan(0);
			expect(stats.reuses).toBeGreaterThanOrEqual(32);
		});
	});

	it("preserves queued async-generator requests without pooling compact snapshots", () => {
		const stats = runWithStats(compiled);
		// The fixture also requests oversized argument buffers, which bypass the pool.
		expect(stats.requests).toBe(stats.dropped);
	});

	it("preserves compiled support nodes under GC stress", () => {
		assertExactLines(
			runToStdout(compiled, { env: { ...hostGc, ...STRESS_ENV } }),
			expected,
		);
	});

	it("reuses interpreted register/argument buffers and preserves request order", () => {
		const stats = runWithStats(interpreted);
		assertBoundedPool(stats);
		expectMissingOptimization("pool suspendable-frame buffers", () => {
			expect(stats.peakRetainedBytes).toBeGreaterThan(0);
			expect(stats.dropped).toBeGreaterThanOrEqual(4);
		});
	});

	it("preserves interpreted support nodes under GC stress", () => {
		assertExactLines(
			runToStdout(interpreted, { env: { ...hostGc, ...STRESS_ENV } }),
			expected,
		);
	});
});

it("settles queued requests and collects abandoned compact async generators under GC stress", () => {
	const fixture = "tests/local/async-generator-snapshot.mjs";
	const binary = buildNativeBinary({
		fixture,
		name: "async-generator-snapshot",
		mainFile: HOST_MAIN,
		toolchainBridge: false,
		production: true,
		outDir,
	});
	assertExactLines(runToStdout(binary, { env: { ...hostGc, ...STRESS_ENV } }), [
		"async-generator-snapshot PASS",
	]);
});

it("preserves scalar spills and boxed entry values under GC stress", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/coroutine-scalar-slots.mjs",
		name: "coroutine-scalar-slots",
		mainFile: HOST_MAIN,
		outDir,
	});
	assertExactLines(runToStdout(binary, { env: { ...hostGc, ...STRESS_ENV } }), [
		"coroutine-scalar-slots PASS",
	]);
});
