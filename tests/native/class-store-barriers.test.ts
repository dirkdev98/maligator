import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinaryResult,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

const fixture = "tests/local/class-store-barriers.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-class-store-barriers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function counter(stderr: string, name: string): number {
	return Number(stderr.match(new RegExp(`(?:^|\\s)${name}=([0-9]+)`, "m"))?.[1] ?? -1);
}

describe("class-slot and constructor stores under incremental collection", () => {
	let binary: string;

	beforeAll(() => {
		const result = buildNativeBinaryResult({
			fixture,
			name: "class-store-barriers",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		binary = result.binaryPath;
		const record = result.programImage.native.functions.find(
			(fn) =>
				fn.body.isClassConstructor &&
				String.fromCharCode(
					...(result.programImage.runtime.stringConstants[fn.body.nameStringIndex] ?? []),
				) === "Record",
		);
		expect(record?.storage?.constructorInitialization).toBeDefined();
	}, 600_000);

	// Concurrent helpers can finish marking before a store lands, so only the edge
	// snapshot protocol is guaranteed to log overwritten values in its SATB buffer.
	it.each([
		{ protocol: "edge snapshots", concurrentObjects: "0", logsOverwrites: true },
		{ protocol: "concurrent reads", concurrentObjects: "1", logsOverwrites: false },
	])(
		"keeps stored references alive and Numbers exact while marking runs with $protocol",
		({ concurrentObjects, logsOverwrites }) => {
			const invocation = resolveHarnessExecutionInvocation(binary);
			const result = spawnSync(invocation.executable, invocation.args, {
				env: {
					...process.env,
					MAL_GC_CONCURRENT_OBJECTS: concurrentObjects,
					MAL_GC_STRESS: "0",
					MAL_GC_THRESHOLD: "262144",
					MAL_GC_MAJOR_EVERY: "2",
					MAL_GC_VERIFY: "1",
					MAL_GC_STATS: "1",
					MAL_PERF_STATS: "1",
				},
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(120_000),
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr || result.stdout).toBe(0);
			assertExactLines(result.stdout, ["class-store-barriers PASS"]);
			expect(counter(result.stderr, "cycles"), result.stderr).toBeGreaterThan(0);
			if (logsOverwrites)
				expect(counter(result.stderr, "satb_high_water"), result.stderr).toBeGreaterThan(
					0,
				);
			expect(counter(result.stderr, "remembered_owners"), result.stderr).toBeGreaterThan(
				0,
			);
			const classLayout =
				/^\[perf-class-layout-stats\] (.*)$/m.exec(result.stderr)?.[1] ?? "";
			// Rounds x slots x the stores of `storeValues`, all through the class layout.
			const methodStores = 16 * 16384 * 7;
			expect(counter(classLayout, "slot_hits"), result.stderr).toBeGreaterThan(
				methodStores,
			);
		},
	);
});
