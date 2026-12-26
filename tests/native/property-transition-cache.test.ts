import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinary,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-property-transition-cache-"));

function field(line: string, name: string): number {
	const value = line.match(new RegExp(`(?:^|\\s)${name}=([0-9]+)(?=\\s|$)`))?.[1];
	if (value === undefined) throw new Error(`Missing or invalid ${name} in ${line}`);
	return Number(value);
}

describe("ordinary property transition inline cache", () => {
	let compiled: string;
	let interpreted: string;
	let negativeCache: string;
	const subclasses = new Map<boolean, string>();

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/property-transition-cache.js",
			name: "property-transition-cache",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/property-transition-cache.js",
			name: "property-transition-cache-ni",
			compiled: false,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		negativeCache = buildNativeBinary({
			fixture: "tests/local/shape-negative-cache.js",
			name: "shape-negative-cache",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		for (const mode of [true, false])
			subclasses.set(
				mode,
				buildNativeBinary({
					fixture: "tests/local/subclass-store-transitions.js",
					name: `subclass-store-transitions-${mode}`,
					compiled: mode,
					outDir,
					environment: { ...process.env, MAL_PERF_STATS: "1" },
				}),
			);
	}, 600_000);

	it.each([
		["compiled", true],
		["interpreted", false],
	])(
		"serves the subclasses that take turns in a base constructor from one site in %s mode",
		(_name, mode) => {
			const result = spawnSync(subclasses.get(mode)!, [], {
				env: { ...process.env, MAL_PERF_STATS: "1", MAL_PERF_CONTROL: "1" },
				encoding: "utf-8",
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr || result.stdout).toBe(0);
			assertExactLines(result.stdout, ["subclass-store-transitions PASS"]);
			const stats = result.stderr
				.split("\n")
				.find((candidate) => candidate.startsWith("[perf-ic-stats]"));
			// A site that can keep only one of them refills its row for each of 4000 instances.
			expect(field(stats ?? "", "store_transition_fills")).toBeLessThan(100);
		},
	);

	it("answers an absent dynamic key again without looking for it in the shape", () => {
		const result = spawnSync(negativeCache, [], {
			env: {
				...process.env,
				MAL_PERF_STATS: "1",
				MAL_PERF_CONTROL: "1",
			},
			encoding: "utf-8",
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		assertExactLines(result.stdout, ["shape-negative-cache PASS"]);
		const line = result.stderr
			.split("\n")
			.find((candidate) => candidate.startsWith("[perf-shape-stats] caller=get_own "));
		expect(line).toBeDefined();
		const stats = line ?? "";
		// The initial lookup reaches the shape; repeated misses should reuse its answer.
		const calls = field(stats, "calls");
		expect(calls).toBeGreaterThan(0);
		expect(field(stats, "misses")).toBeLessThan(64);
		expect(field(stats, "comparisons")).toBeLessThanOrEqual(calls * 2);

		const stressed = spawnSync(negativeCache, [], {
			env: {
				...process.env,
				MAL_PERF_STATS: "1",
				MAL_PERF_CONTROL: "1",
				MAL_HOST_GC: "1",
				...STRESS_ENV,
			},
			encoding: "utf-8",
			timeout: 60_000,
		});
		if (stressed.error !== undefined) throw stressed.error;
		expect(stressed.status, stressed.stderr || stressed.stdout).toBe(0);
		assertExactLines(stressed.stdout, ["shape-negative-cache PASS"]);
	});

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	])(
		"reuses store transitions until the prototype epoch moves in %s mode",
		(_name, binary) => {
			const result = spawnSync(binary(), [], {
				env: {
					...process.env,
					MAL_PERF_STATS: "1",
					MAL_PERF_CONTROL: "1",
				},
				encoding: "utf-8",
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr || result.stdout).toBe(0);
			assertExactLines(result.stdout, ["property-transition-cache PASS"]);
			const line = result.stderr
				.split("\n")
				.find((candidate) => candidate.startsWith("[perf-ic-stats]"));
			expect(line).toBeDefined();
			const stats = line ?? "";
			expect(field(stats, "store_transition_fills")).toBeLessThanOrEqual(4);
			expect(field(stats, "store_transition_hits")).toBeGreaterThanOrEqual(28);
			expect(field(stats, "prototype_epoch_invalidations")).toBeGreaterThan(0);
		},
	);

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	])("keeps transition values sound under GC stress in %s mode", (_name, binary) => {
		const result = spawnSync(binary(), [], {
			env: {
				...process.env,
				MAL_PERF_STATS: "1",
				MAL_PERF_CONTROL: "1",
				MAL_HOST_GC: "1",
				...STRESS_ENV,
			},
			encoding: "utf-8",
			timeout: 60_000,
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		assertExactLines(result.stdout, ["property-transition-cache PASS"]);
	});
});
