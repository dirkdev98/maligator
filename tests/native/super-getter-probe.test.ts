import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/super-getter-exact-probe.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-super-getter-probe-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("super getter probes", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "super-getter-probe",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		}));
		expected = nodeReferenceOutput([fixture]);
	}, 600_000);

	it("call the current super getter as the base's accessor is redefined, removed and reparented", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	});

	it("serve a steady super getter probe from the base object's row", () => {
		const invocation = resolveHarnessExecutionInvocation(compiled);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(60_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
		const stats = /^\[perf-ic-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
		const counter = (name: string) =>
			Number(new RegExp(`\\b${name}=(\\d+)`).exec(stats)?.[1]);
		// Each call's first 150 reads pass two super probes on unchanged bases.
		expectMissingOptimization("cache super reads through the home object", () => {
			expect(counter("accessor_probe_exact_hits")).toBeGreaterThan(3 * 150);
		});
	});
});

it("probes super getters through the current prototype of class, static and literal homes", () => {
	const fixture = "tests/local/super-getter-home-probe.mjs";
	const env = { ...process.env, MAL_PERF_STATS: "1" };
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "super-getter-home-probe",
		outDir,
		environment: env,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	}
	const invocation = resolveHarnessExecutionInvocation(pair.compiled);
	const result = spawnSync(invocation.executable, invocation.args, {
		env,
		encoding: "utf8",
		timeout: scaledNativeRunTimeoutMs(60_000),
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(expected);
	// The literal home alone serves nearly all of its 400 reads from the home's row.
	const hits = /\bsuper_home_getter_hits=(\d+)/.exec(result.stderr)?.[1];
	expectMissingOptimization("cache super reads through the home object", () => {
		expect(Number(hits)).toBeGreaterThan(400);
	});
}, 600_000);

it("reuses super methods across receiver writes and observes prototype changes", () => {
	const fixture = "tests/local/super-method-cache.mjs";
	const rounds = 97;
	const env = {
		...process.env,
		SUPER_METHOD_ROUNDS: String(rounds),
		MAL_PERF_STATS: "1",
	};
	const expected = nodeReferenceOutput([fixture], { env });
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "super-method-cache",
		outDir,
		production: true,
		config: resolveBuildConfig({}),
		environment: env,
	});
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
	const result = spawnSync(pair.compiled, [], { env, encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(expected);
	const hits = /\bsuper_home_value_hits=(\d+)/.exec(result.stderr)?.[1];
	expectMissingOptimization("cache super reads through the home object", () => {
		expect(Number(hits)).toBeGreaterThanOrEqual(rounds - 1);
	});
}, 600_000);
