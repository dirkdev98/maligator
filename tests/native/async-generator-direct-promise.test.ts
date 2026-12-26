import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, STRESS_ENV } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-async-generator-direct-promise-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const expected = "async-generator-direct-promise PASS";
// The fixture explicitly collects twice while all 65 requests are pending.
// Periodic stress still moves collections across surrounding safepoints without
// multiplying the same root proof by every Promise/ShadowRealm safepoint.
const PENDING_REQUEST_STRESS_ENV = {
	...STRESS_ENV,
	MAL_GC_STRESS: "16",
};

function run(binary: string, env: NodeJS.ProcessEnv = {}, timeout = 120_000): string {
	const result = spawnSync(binary, [], {
		env: { ...process.env, MAL_HOST_GC: "1", ...env },
		encoding: "utf8",
		timeout,
	});
	if (result.error !== undefined) throw result.error;
	// ShadowRealm evaluation retains the Node globals, so the unhandled marker
	// rejection exits 1 as it does in Node.
	expect(result.status, result.stderr).toBe(1);
	expect(result.stdout.trim(), result.stderr).toBe(expected);
	expect(result.stderr).toContain(
		"Uncaught (in promise) Error: async-generator-direct-unhandled-marker",
	);
	return result.stderr;
}

describe("direct async-generator request Promises", () => {
	let compiled: string;
	let interpreted: string;
	let instrumented: string;
	let poolOverflow: string;
	let crossRealm: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture: "tests/local/async-generator-direct-promise.js",
			name: "async-generator-direct-promise",
			evalEnabled: true,
			realmsEnabled: true,
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: "tests/local/async-generator-direct-promise.js",
			name: "async-generator-direct-promise-ni",
			evalEnabled: true,
			realmsEnabled: true,
			compiled: false,
			outDir,
		});
		instrumented = buildNativeBinary({
			fixture: "tests/local/async-generator-direct-promise.js",
			name: "async-generator-direct-promise-perf",
			evalEnabled: true,
			realmsEnabled: true,
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		poolOverflow = buildNativeBinary({
			fixture: "tests/local/async-generator-request-pool-overflow.js",
			name: "async-generator-request-pool-overflow",
			compiled: true,
			outDir,
		});
		crossRealm = buildNativeBinary({
			fixture: "tests/local/async-generator-cross-realm-request.js",
			name: "async-generator-cross-realm-request",
			evalEnabled: true,
			compiled: true,
			mainFile: "runtime/test262_main.c",
			outDir,
			realmsEnabled: true,
		});
	});

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)("preserves %s request behavior", (_name, binary) => {
		run(binary());
	});

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)(
		"retains pending %s requests under GC stress",
		(_name, binary) => {
			run(binary(), PENDING_REQUEST_STRESS_ENV, 120_000);
		},
		130_000,
	);

	it("retains pending requests under automatic major GC", () => {
		run(compiled, {
			MAL_GC_THRESHOLD: "262144",
			MAL_GC_VERIFY: "1",
			MAL_GC_MAJOR_EVERY: "1",
		});
	});

	it("reports direct requests without per-request callback pairs", () => {
		const stderr = run(instrumented, { MAL_PERF_STATS: "1" });
		const direct = Number(
			stderr.match(/\basync_generator_direct_requests=(\d+)(?=\s|$)/)?.[1],
		);
		const pairs = Number(stderr.match(/\bresolving_pairs=(\d+)(?=\s|$)/)?.[1]);
		expect(direct, stderr).toBeGreaterThan(0);
		expect(pairs, stderr).toBeLessThan(direct);
	});

	it("caps and reuses the request pool after an overflow batch", () => {
		const result = spawnSync(poolOverflow, [], {
			env: { ...process.env, MAL_GC_STATS: "1", MAL_PROMISE_STATS: "1" },
			encoding: "utf8",
			timeout: 60_000,
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("async-generator-request-pool-overflow PASS");
		const allocations = Number(
			result.stderr.match(/\brequest_allocations=(\d+)(?=\s|$)/)?.[1],
		);
		const reuses = Number(result.stderr.match(/\brequest_reuses=(\d+)(?=\s|$)/)?.[1]);
		expect(allocations, result.stderr).toBeGreaterThan(0);
		expect(reuses, result.stderr).toBeGreaterThan(0);
		expect(reuses).toBeLessThanOrEqual(4096);
	});

	it("retains the request Promise realm while a foreign generator resumes", () => {
		const result = spawnSync(crossRealm, [], {
			env: { ...process.env, MAL_TEST262: "1" },
			encoding: "utf8",
			timeout: 60_000,
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("async-generator-cross-realm-request PASS");
	});
});
