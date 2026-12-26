import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-gc-"));

const HOST_GC: NodeJS.ProcessEnv = { MAL_HOST_GC: "1" };

/**
 * A GC fixture and how to drive it. The weak-pass / coroutine fixtures need the
 * HOST event loop (real macrotask turns → a microtask checkpoint per turn, so
 * ClearKeptObjects runs and enqueued FinalizationRegistry jobs drain); the
 * synchronous fixtures use the default test262 main.
 */
interface GcFixture {
	fixture: string;
	name: string;
	tag: string;
	mainFile?: string;
	evalEnabled?: boolean;
	/** Extra run env merged into every run of this fixture (both plain and stress). */
	env?: NodeJS.ProcessEnv;
	/** Runtime compilation uses the same interval as the dedicated compiler GC lane. */
	stressEnv?: NodeJS.ProcessEnv;
}

const FIXTURES: Array<GcFixture> = [
	// Cycle reclamation + root-frame + call-return poll rooting (live-bytes based).
	{ fixture: "tests/local/gctest.js", name: "gctest", tag: "gctest" },
	// Returns collect while a deep recursion unwinds without entering a function.
	{
		fixture: "tests/local/gc-recursion-unwind.js",
		name: "gc-recursion-unwind",
		tag: "gc-recursion-unwind",
		env: { MAL_GC_STATS: "1", MAL_GC_CONTROL: "1" },
	},
	// WeakRef / FinalizationRegistry / ClearKeptObjects + cycle reclamation observed
	// via the weak pass.
	{
		fixture: "tests/local/gcweak.js",
		name: "gcweak",
		tag: "gcweak",
		mainFile: HOST_MAIN,
	},
	// WeakMap ephemeron fixpoint: plain death, chained revival, key-in-own-value.
	{
		fixture: "tests/local/gcephemeron.js",
		name: "gcephemeron",
		tag: "gcephemeron",
		mainFile: HOST_MAIN,
	},
	// Coroutine-frame tracing: suspended generator/async/async-gen across GC +
	// regressions (uninit-frame and COMPLETED-frame).
	{
		fixture: "tests/local/gccoroutine.js",
		name: "gccoroutine",
		tag: "gccoroutine",
		mainFile: HOST_MAIN,
	},
	// The explicit collections bracket eval while its generator is suspended. Avoid
	// collecting the whole compiler heap at every instruction during compilation.
	{
		fixture: "tests/local/gccoroutine-eval.js",
		name: "gccoroutine-eval",
		tag: "gccoroutine-eval",
		mainFile: HOST_MAIN,
		evalEnabled: true,
		stressEnv: { MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" },
	},
	// RAW-table delete/clear barrier: Map/Set/dictionary deletes interleaved with GC.
	{ fixture: "tests/local/gctable.js", name: "gctable", tag: "gctable" },
	// Incremental major collection under AUTO-triggered cycles: a small threshold
	// + major-every-1 drive many auto cycles so the mark/sweep slices interleave with
	// live mutation (SATB + card barriers, coroutine-resume shade, weak refs).
	{
		fixture: "tests/local/gcconc.js",
		name: "gcconc",
		tag: "gcconc",
		mainFile: HOST_MAIN,
		env: { MAL_GC_THRESHOLD: "1048576", MAL_GC_MAJOR_EVERY: "1", MAL_GC_VERIFY: "1" },
	},
	{
		fixture: "tests/local/gc-worker-batches.js",
		name: "gc-worker-batches",
		tag: "gc-worker-batches",
		stressEnv: { MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" },
	},
	{
		fixture: "tests/local/gc-concurrent-workers.js",
		name: "gc-concurrent-workers",
		tag: "gc-concurrent-workers",
		env: { MAL_GC_THRESHOLD: "1048576", MAL_GC_MAJOR_EVERY: "1" },
		stressEnv: { MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" },
	},
	// Helpers trace objects and arrays while the mutator moves their children between
	// slots, vectors and tables.
	{
		fixture: "tests/local/gc-concurrent-objects.js",
		name: "gc-concurrent-objects",
		tag: "gc-concurrent-objects",
		env: {
			MAL_GC_CONCURRENT_OBJECTS: "1",
			MAL_GC_THRESHOLD: "1048576",
			MAL_GC_MAJOR_EVERY: "1",
			MAL_GC_VERIFY: "1",
		},
		// Stress collects synchronously, so a sparser cadence keeps the sanitizer lanes in budget.
		stressEnv: { MAL_GC_STRESS: "5000", MAL_GC_VERIFY: "1" },
	},
	// The cells that compiled code takes itself, with what died in them poisoned.
	{
		fixture: "tests/local/gc-inline-cells.js",
		name: "gc-inline-cells",
		tag: "gc-inline-cells",
	},
	{
		fixture: "tests/local/gc-error-stack-marker.js",
		name: "gc-error-stack-marker",
		tag: "gc-error-stack-marker",
	},
	// Minors defer the finalizers of dead owners to later safepoints while live
	// objects keep using what those owners shared.
	{
		fixture: "tests/local/gc-deferred-finalizers.js",
		name: "gc-deferred-finalizers",
		tag: "gc-deferred-finalizers",
		env: { MAL_GC_THRESHOLD: "1048576", MAL_GC_VERIFY: "1" },
		stressEnv: { MAL_GC_STRESS: "100", MAL_GC_VERIFY: "1" },
	},
	// Collections skip the element vectors of arrays that held only numbers, so every
	// element store path must end that state before a collection runs.
	{
		fixture: "tests/local/gc-pointer-free-arrays.js",
		name: "gc-pointer-free-arrays",
		tag: "gc-pointer-free-arrays",
		env: { MAL_GC_THRESHOLD: "1048576", MAL_GC_VERIFY: "1" },
		// Verification walks the heap at every stress collection; a sparser cadence keeps
		// the interpreter and sanitizer lanes in budget.
		stressEnv: { MAL_GC_STRESS: "5000", MAL_GC_VERIFY: "1" },
	},
];

describe("targeted GC unit tests", () => {
	for (const spec of FIXTURES) {
		describe(spec.tag, () => {
			let compiled: string;
			let interp: string;
			beforeAll(() => {
				const pair = buildBackendPairFromOneProgramImage({
					fixture: spec.fixture,
					name: spec.name,
					mainFile: spec.mainFile,
					evalEnabled: spec.evalEnabled,
					outDir,
				});
				({ compiled, interpreted: interp } = pair);
			});

			it("compiled backend", () => {
				assertPassLine(
					runToStdout(compiled, { env: { ...HOST_GC, ...spec.env } }),
					spec.tag,
				);
			});

			if (spec.tag === "gcconc") {
				it("runs an automatic major cycle across allocations", () => {
					const invocation = resolveHarnessExecutionInvocation(compiled);
					const result = spawnSync(invocation.executable, invocation.args, {
						env: { ...process.env, ...HOST_GC, ...spec.env, MAL_GC_STATS: "1" },
						encoding: "utf8",
						timeout: scaledNativeRunTimeoutMs(120_000),
					});
					if (result.error !== undefined) throw result.error;
					expect(result.status, result.stderr || result.stdout).toBe(0);
					assertPassLine(result.stdout, spec.tag);
					const cycles = Number(result.stderr.match(/\bcycles=(\d+)/)?.[1] ?? 0);
					const cycleAllocation = Number(
						result.stderr.match(/\bcycle_allocated_bytes=(\d+)/)?.[1] ?? 0,
					);
					expect(cycles).toBeGreaterThan(0);
					expect(cycleAllocation).toBeGreaterThan(0);
					const peakLive = Number(
						result.stderr.match(/\bpeak_live_bytes=(\d+)/)?.[1] ?? 0,
					);
					const allocated = Number(
						result.stderr.match(/\ballocated_bytes=(\d+)/)?.[1] ?? 0,
					);
					expect(peakLive).toBeGreaterThan(0);
					expect(peakLive).toBeLessThan(allocated / 2);
				});
			}

			if (spec.tag === "gc-worker-batches") {
				it("drains native worker graphs and preserves deferred edges", (ctx) => {
					const invocation = resolveHarnessExecutionInvocation(compiled);
					const result = spawnSync(invocation.executable, invocation.args, {
						env: { ...process.env, ...HOST_GC, MAL_GC_STATS: "1", MAL_GC_VERIFY: "1" },
						encoding: "utf8",
						timeout: scaledNativeRunTimeoutMs(120_000),
					});
					if (result.error !== undefined) throw result.error;
					expect(result.status, result.stderr || result.stdout).toBe(0);
					assertPassLine(result.stdout, spec.tag);
					if (/\bworker_limit=0\b/.test(result.stderr)) {
						ctx.skip("GC workers unavailable at this CPU capacity");
					}
					expect(
						Number(result.stderr.match(/\bworker_traces=(\d+)/)?.[1] ?? 0),
					).toBeGreaterThan(0);
					expect(
						Number(result.stderr.match(/\bworker_drain_traces=(\d+)/)?.[1] ?? 0),
					).toBeGreaterThan(0);
				});
			}

			if (spec.tag === "gc-concurrent-workers") {
				it("dispatches immutable cells to background workers", (ctx) => {
					const invocation = resolveHarnessExecutionInvocation(compiled);
					const result = spawnSync(invocation.executable, invocation.args, {
						env: { ...process.env, ...HOST_GC, ...spec.env, MAL_GC_STATS: "1" },
						encoding: "utf8",
						timeout: scaledNativeRunTimeoutMs(120_000),
					});
					if (result.error !== undefined) throw result.error;
					expect(result.status, result.stderr || result.stdout).toBe(0);
					assertPassLine(result.stdout, spec.tag);
					if (/\bworker_limit=0\b/.test(result.stderr)) {
						ctx.skip("GC workers unavailable at this CPU capacity");
					}
					expect(
						Number(result.stderr.match(/\bconcurrent_batches=(\d+)/)?.[1] ?? 0),
					).toBeGreaterThan(0);
					expect(
						Number(result.stderr.match(/\bconcurrent_traces=(\d+)/)?.[1] ?? 0),
					).toBeGreaterThan(0);
					expect(
						Number(result.stderr.match(/\bconcurrent_env_traces=(\d+)/)?.[1] ?? 0),
					).toBeGreaterThan(0);
					expect(
						Number(result.stderr.match(/\bconcurrent_discoveries=(\d+)/)?.[1] ?? 0),
					).toBeGreaterThan(0);
					expect(
						Number(result.stderr.match(/\bconcurrent_worker_cpu_ms=([\d.]+)/)?.[1] ?? 0),
					).toBeGreaterThan(0);
				});
			}

			if (spec.tag === "gc-concurrent-objects") {
				it("traces objects and arrays on helpers while they move", (ctx) => {
					const invocation = resolveHarnessExecutionInvocation(compiled);
					const result = spawnSync(invocation.executable, invocation.args, {
						env: { ...process.env, ...HOST_GC, ...spec.env, MAL_GC_STATS: "1" },
						encoding: "utf8",
						timeout: scaledNativeRunTimeoutMs(120_000),
					});
					if (result.error !== undefined) throw result.error;
					expect(result.status, result.stderr || result.stdout).toBe(0);
					assertPassLine(result.stdout, spec.tag);
					if (/\bworker_limit=0\b/.test(result.stderr)) {
						ctx.skip("GC workers unavailable at this CPU capacity");
					}
					for (const counter of ["concurrent_object_traces", "concurrent_array_traces"]) {
						const value = result.stderr.match(new RegExp(`\\b${counter}=(\\d+)`))?.[1];
						expect(Number(value ?? 0), counter).toBeGreaterThan(0);
					}
				});
			}

			if (spec.tag === "gc-pointer-free-arrays") {
				it("keeps arrays that held only numbers pointer-free across collections", () => {
					const invocation = resolveHarnessExecutionInvocation(compiled);
					const result = spawnSync(invocation.executable, invocation.args, {
						env: { ...process.env, ...HOST_GC, ...spec.env, MAL_GC_STATS: "1" },
						encoding: "utf8",
						timeout: scaledNativeRunTimeoutMs(120_000),
					});
					if (result.error !== undefined) throw result.error;
					expect(result.status, result.stderr || result.stdout).toBe(0);
					assertPassLine(result.stdout, spec.tag);
					expect(
						Number(
							result.stderr.match(/\bminor_survivor_pointer_free_slots=(\d+)/)?.[1] ?? 0,
						),
					).toBeGreaterThan(0);
				});
			}

			it(
				"compiled + MAL_GC_STRESS + MAL_GC_VERIFY",
				() => {
					assertPassLine(
						runToStdout(compiled, {
							env: { ...HOST_GC, ...spec.env, ...(spec.stressEnv ?? STRESS_ENV) },
						}),
						spec.tag,
					);
				},
				scaledNativeRunTimeoutMs(120_000),
			);

			it("interpreter backend (Tier B root walk)", () => {
				assertPassLine(
					runToStdout(interp, { env: { ...HOST_GC, ...spec.env } }),
					spec.tag,
				);
			});

			it(
				"interpreter + MAL_GC_STRESS + MAL_GC_VERIFY",
				() => {
					assertPassLine(
						runToStdout(interp, {
							env: { ...HOST_GC, ...spec.env, ...(spec.stressEnv ?? STRESS_ENV) },
						}),
						spec.tag,
					);
				},
				scaledNativeRunTimeoutMs(120_000),
			);
		});
	}
});
