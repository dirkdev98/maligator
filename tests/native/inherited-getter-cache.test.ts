import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/inherited-getter-cache.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-inherited-getter-cache-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("inherited getter cache rows", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "inherited-getter-cache",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "inherited-getter-cache-ni",
			compiled: false,
			outDir,
		});
	}, 600_000);

	it("calls the current getter on every read as the chain changes", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("keeps getter rows sound when collections finalize prototypes", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	});

	it("keeps a site's own-field row while another record's getter alternates with it", () => {
		const binary = buildNativeBinary({
			fixture,
			name: "inherited-getter-cache-perf",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
		const rounds = Number(/^alternating \d+ calls (\d+) /m.exec(expected)?.[1]);
		const stats = /^\[perf-ic-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
		const fills = Number(/\binherited_getter_fills=(\d+)/.exec(stats)?.[1]);
		// Refilling the site for each getter read would take at least one fill per round.
		expect(fills).toBeLessThan(rounds / 10);
	}, 600_000);
});

describe("inherited accessor rows for overriding subclasses", () => {
	const fixture = "tests/local/overridden-accessor-cache.js";
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
	});

	it("call the accessor each receiver's chain resolves as either chain changes", () => {
		for (const compiled of [true, false]) {
			const binary = buildNativeBinary({
				fixture,
				name: `overridden-accessor-cache-${compiled ? "c" : "i"}`,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	}, 600_000);

	it("keep one row for a site alternating between an accessor and its override", () => {
		const binary = buildNativeBinary({
			fixture,
			name: "overridden-accessor-cache-perf",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
		const rounds = Number(/^overridden (\d+) rounds /m.exec(expected)?.[1]);
		const stats = /^\[perf-ic-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
		const counter = (name: string) =>
			Number(new RegExp(`\\b${name}=(\\d+)`).exec(stats)?.[1]);
		// A probe row that gave up on the second layout would send each of its reads
		// through the site's generic load, and a setter row would refill on every switch.
		expectMissingOptimization(
			"probe alternating private getters through one layout row",
			() => {
				expect(counter("load_inherited_getter_hits")).toBeLessThan(rounds / 10);
			},
		);
		expect(counter("inherited_setter_fills")).toBeLessThan(rounds / 10);
	}, 600_000);
});
