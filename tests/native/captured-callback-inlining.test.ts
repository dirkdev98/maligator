import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("inlines nonescaping captured callbacks without changing guarded fallbacks", () => {
	const fixture = "tests/local/captured-callback-inlining.js";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-callback-inlining-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-callback-inlining",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it.each(["mjs", "cjs"])(
	"matches Node for Array callbacks passed by their declaration's binding in .%s",
	(extension) => {
		const fixture = `tests/local/declared-array-callbacks.${extension}`;
		const expected = nodeReferenceOutput([fixture]);
		const outDir = mkdtempSync(join(tmpdir(), "mal-declared-array-callbacks-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `declared-array-callbacks-${extension}`,
				config: resolveBuildConfig({
					engine: { primordials: "locked", eval: false, realms: false },
				}),
				outDir,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
					expected,
				);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);

it("preserves activation-sensitive CommonJS helpers across strict callers", () => {
	const fixture = "tests/local/captured-callback-inlining.cjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-cjs-callback-inlining-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "cjs-callback-inlining",
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("runs replaceable closure callbacks inline only while the binding holds the closure", () => {
	const fixture = "tests/local/guarded-closure-callbacks.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-guarded-closure-callbacks-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "guarded-closure-callbacks",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
		const invocation = resolveHarnessExecutionInvocation(pair.compiled);
		const measured = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
		});
		expect(measured.status, measured.stderr).toBe(0);
		expect(measured.stdout).toBe(expected);
		const kernelCalls = measured.stderr.match(/iteration_direct_hits=(\d+)/);
		expect(kernelCalls, measured.stderr).not.toBeNull();
		// The 300 warm rounds make 14 method calls each through a binding that still holds
		// its own closure; only the rounds after a replacement reach the runtime kernel.
		expect(Number(kernelCalls![1])).toBeLessThan(300 * 14);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("calls closures read back out of an array inline only while the guard matches", () => {
	const fixture = "tests/local/guarded-closure-element-calls.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-guarded-closure-element-calls-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "guarded-closure-element-calls",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("publishes captured loop writes to observers, handlers and suspended closures", () => {
	const fixture = "tests/local/captured-loop-promotion.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-promotion-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-promotion",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("returns from a promoted captured loop with no iteration before its body admission", () => {
	const fixture = "tests/local/captured-loop-zero-trip.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-zero-trip-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-zero-trip",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
		}
		const invocation = resolveHarnessExecutionInvocation(pair.compiled);
		const measured = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
		});
		expect(measured.status, measured.stderr).toBe(0);
		expect(measured.stdout).toBe(expected);
		const zeroTripCalls = Number(/^zero trips (\d+) /m.exec(expected)?.[1]);
		const indexedProbes = measured.stderr.match(/\bindexed_attempts=(\d+)/);
		expect(indexedProbes, measured.stderr).not.toBeNull();
		// Body admission probes the callee's array element once per call that reaches it.
		expect(Number(indexedProbes![1])).toBeLessThan(zeroTripCalls / 10);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("replays captured loop side exits from the last published iteration", () => {
	const fixture = "tests/local/captured-loop-side-exits.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-side-exits-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-side-exits",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const invocation = resolveHarnessExecutionInvocation(pair.compiled);
		const measured = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
		});
		expect(measured.status, measured.stderr).toBe(0);
		expect(measured.stdout).toBe(expected);
		expectMissingOptimization("carry captured cells through indexed scalar loops", () => {
			expect(Number(measured.stderr.match(/\bindexed_hits=(\d+)/)?.[1])).toBeGreaterThan(
				0,
			);
		});
		expect(runToStdout(pair.interpreted)).toBe(expected);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("reloads and publishes captured loop cells beyond the carry limit", () => {
	const fixture = "tests/local/captured-loop-many-cells.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-many-cells-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-many-cells",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const invocation = resolveHarnessExecutionInvocation(pair.compiled);
		const measured = spawnSync(invocation.executable, invocation.args, {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
		});
		expect(measured.status, measured.stderr).toBe(0);
		expect(measured.stdout).toBe(expected);
		// Only the two captured loops can account for these probes. Even without bailout,
		// the five-cell loop has 14 iterations and the eight-cell loop has eight.
		expectMissingOptimization("carry captured cells through indexed scalar loops", () => {
			expect(Number(measured.stderr.match(/\bindexed_hits=(\d+)/)?.[1])).toBeGreaterThan(
				14,
			);
		});
		expect(runToStdout(pair.interpreted)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);
