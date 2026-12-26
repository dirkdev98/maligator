import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	buildNativeBinaryResult,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-gc-snapshot-overlap-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** Helpers reach objects and arrays as copied edge snapshots, or read them directly. */
const OBJECT_TRACING = [
	{ name: "edge snapshots", env: { MAL_GC_CONCURRENT_OBJECTS: "0" } },
	{ name: "concurrent reads", env: { MAL_GC_CONCURRENT_OBJECTS: "1" } },
] as const;

const builtFixtures = new Map<string, string>();
function fixtureBinary(name: string, mainFile: string): string {
	let binary = builtFixtures.get(name);
	if (binary === undefined) {
		binary = buildNativeBinary({
			fixture: "tests/local/fibertest_stub.js",
			name,
			mainFile,
			outDir,
		});
		builtFixtures.set(name, binary);
	}
	return binary;
}

/** Runs a paused-helper fixture; returns its statistics, or nothing when it skipped. */
function runPausedHelper(
	binary: string,
	name: string,
	args: Array<string>,
	env: NodeJS.ProcessEnv,
): ((counter: string) => number) | undefined {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, [...invocation.args, ...args], {
		env: {
			...process.env,
			...env,
			MAL_GC_STRESS: "0",
			MAL_GC_MAJOR_EVERY: "1",
			MAL_GC_VERIFY: "1",
			MAL_GC_STATS: "1",
		},
		encoding: "utf8",
		timeout: scaledNativeRunTimeoutMs(120_000),
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr || result.stdout).toBe(0);
	if (result.stdout === `${name} SKIP\n`) {
		expect(result.stderr).toMatch(/\bworker_limit=0\b/);
		return undefined;
	}
	expect(result.stdout).toBe(`${name} PASS\n`);
	return (counter) =>
		Number(result.stderr.match(new RegExp(`\\b${counter}=([\\d.]+)`))?.[1] ?? 0);
}

describe("objects and arrays a paused helper traces", () => {
	for (const tracing of OBJECT_TRACING) {
		describe(tracing.name, () => {
			it("retains dense edges across overwrite, delete, reverse and resize", (ctx) => {
				const name = "gc-snapshot-overlap";
				const stats = runPausedHelper(
					fixtureBinary(name, "tests/fixtures/gc-snapshot-overlap/main.c"),
					name,
					[],
					tracing.env,
				);
				if (stats === undefined)
					return ctx.skip("GC workers unavailable at this CPU capacity");
				if (tracing.env.MAL_GC_CONCURRENT_OBJECTS === "0") {
					expect(stats("snapshot_discoveries")).toBeGreaterThan(0);
				} else {
					// The reversal during the read hands the array back to the mutator.
					expect(stats("concurrent_handbacks")).toBeGreaterThan(0);
				}
			});

			it("retains a record's edges across an overwrite and new properties", (ctx) => {
				const name = "gc-snapshot-object";
				const stats = runPausedHelper(
					fixtureBinary(name, "tests/fixtures/gc-snapshot-object/main.c"),
					name,
					[],
					tracing.env,
				);
				if (stats === undefined)
					return ctx.skip("GC workers unavailable at this CPU capacity");
				if (tracing.env.MAL_GC_CONCURRENT_OBJECTS === "0") {
					// Snapshots copy only the heap values among the fields they examine.
					expect(stats("snapshot_discoveries")).toBeGreaterThan(0);
					expect(stats("snapshot_examined_values")).toBeGreaterThan(
						stats("snapshot_values"),
					);
				} else {
					expect(stats("concurrent_handbacks")).toBeGreaterThan(0);
					expect(stats("retired_raw_frees")).toBeGreaterThan(0);
				}
			});
		});
	}

	it("copies pointer-heavy shaped records with shared values into edge snapshots", (ctx) => {
		const name = "gc-snapshot-object";
		const stats = runPausedHelper(
			fixtureBinary(name, "tests/fixtures/gc-snapshot-object/main.c"),
			name,
			["pointer"],
			OBJECT_TRACING[0].env,
		);
		if (stats === undefined)
			return ctx.skip("GC workers unavailable at this CPU capacity");
		const examined = stats("snapshot_examined_values");
		expect(examined).toBeGreaterThan(0);
		expect(stats("snapshot_values")).toBeLessThanOrEqual(examined);
		expect(stats("snapshot_values") / examined).toBeGreaterThan(0.9);
	});
});

describe("dense array fill barriers", () => {
	it("remembers one young value across a filled range in an old array", () => {
		const binary = fixtureBinary(
			"gc-dense-fill-card",
			"tests/fixtures/gc-dense-fill-card/main.c",
		);
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: {
				...process.env,
				MAL_GC_STRESS: "0",
				MAL_GC_MAJOR_EVERY: "8",
				MAL_GC_VERIFY: "1",
				MAL_GC_STATS: "1",
			},
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toBe("gc-dense-fill-card PASS\n");
		expect(Number(result.stderr.match(/\bminor=(\d+)/)?.[1] ?? 0)).toBeGreaterThan(0);
	});
});

describe("compiled roots while a helper traces objects", () => {
	let build: ReturnType<typeof buildNativeBinaryResult> | undefined;
	function compiledBoundary(): ReturnType<typeof buildNativeBinaryResult> {
		build ??= buildNativeBinaryResult({
			fixture: "tests/local/gc-compiled-worker-boundary.js",
			name: "gc-compiled-worker-boundary",
			mainFile: "tests/fixtures/gc-compiled-worker-boundary/main.c",
			outDir,
			nativeStackRoots: "precise",
		});
		return build;
	}

	for (const tracing of OBJECT_TRACING) {
		it(`retains the returned token across the helper's poll with ${tracing.name}`, (ctx) => {
			const name = "gc-compiled-worker-boundary";
			const stats = runPausedHelper(compiledBoundary().binaryPath, name, [], tracing.env);
			if (stats === undefined)
				return ctx.skip("GC workers unavailable at this CPU capacity");
			expect(
				stats(
					tracing.env.MAL_GC_CONCURRENT_OBJECTS === "0"
						? "snapshot_discoveries"
						: "concurrent_object_traces",
				),
			).toBeGreaterThan(0);
		}, 600_000);
	}
});
