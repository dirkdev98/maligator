import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

const latencyBins =
	"(?:0to10|10to25|25to50|50to100|100to250|250to500|500to1000|1000to2500|2500to5000|ge5000)us";

function latencyCount(stats: string, name: string): number {
	const bins = [...stats.matchAll(new RegExp(`\\b${name}_${latencyBins}=(\\d+)`, "g"))];
	expect(bins).toHaveLength(10);
	return bins.reduce((total, match) => total + Number(match[1]), 0);
}

function expectCompletePauses(file: string): void {
	const bytes = readFileSync(file);
	expect(bytes.subarray(0, 8).toString()).toBe("MALPROF7");
	const headerBytes = 84;
	const recordBytes = 40;
	const count = bytes.readUInt32LE(12);
	const end = headerBytes + count * recordBytes;
	expect(bytes.length).toBeGreaterThanOrEqual(end);
	const GC_BEGIN = 3;
	const GC_END = 4;
	let active = false;
	let completed = 0;
	for (let offset = headerBytes; offset < end; offset += recordBytes) {
		const kind = bytes.readUInt8(offset);
		if (kind === GC_BEGIN) {
			expect(active, file).toBe(false);
			active = true;
		} else if (kind === GC_END) {
			expect(active, file).toBe(true);
			active = false;
			completed++;
		}
	}
	expect(active, file).toBe(false);
	expect(completed, file).toBeGreaterThan(0);
}

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-gc-idle-completion-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("GC idle completion", () => {
	let binary: string;
	let profileBinary: string;

	// Only this file links the profile-enabled runtime, so a runtime-changing push
	// rebuilds it cold. Building in the hook keeps that under the native project's
	// cold-build budget; each execution keeps its own deadline.
	beforeAll(() => {
		const build = {
			fixture: "tests/local/fibertest_stub.js",
			mainFile: "tests/fixtures/gc-idle-completion/main.c",
			outDir,
		};
		binary = buildNativeBinary({ ...build, name: "gc-idle-completion" });
		profileBinary = buildNativeBinary({
			...build,
			name: "gc-idle-profile",
			profileEnabled: true,
		});
	});

	it("finishes before idle without repeating idle notification or waiting for reactor work", () => {
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			env: {
				...process.env,
				MAL_GC_STRESS: "0",
				MAL_GC_MAJOR_EVERY: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_STATS: "1",
			},
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.signal || result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toBe("gc-idle-completion PASS\n");
		// The incremental cycle closes its marking with a minor inside its own pauses.
		expect(result.stderr).toMatch(/\bcollections=3 minor=1 major=2 pauses=3\b/);
		const stats = result.stderr.match(/^\[gc-stats\].*$/m)?.[0];
		expect(stats).toBeDefined();
		expect(latencyCount(stats!, "pause_major_slice")).toBe(1);
		expect(latencyCount(stats!, "pause_finish_pending")).toBe(1);
		expect(latencyCount(stats!, "pause_explicit")).toBe(1);
		expect(latencyCount(stats!, "pause_backstop")).toBe(0);
		expect(latencyCount(stats!, "pause_minor")).toBe(0);
		expect(latencyCount(stats!, "pause_stress_major")).toBe(0);
		expect(latencyCount(stats!, "pause_stress_minor")).toBe(0);
	});

	it("attributes an allocation backstop to one complete pause", () => {
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, [...invocation.args, "backstop"], {
			env: {
				...process.env,
				MAL_GC_STRESS: "0",
				MAL_GC_MAJOR_EVERY: "1",
				MAL_GC_STATS: "1",
			},
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toBe("gc-idle-completion PASS\n");
		const stats = result.stderr.match(/^\[gc-stats\].*$/m)?.[0];
		expect(stats).toBeDefined();
		expect(stats).toMatch(/\bsync_backstop=1\b/);
		expect(stats).toMatch(/\bpauses=2\b/);
		expect(latencyCount(stats!, "pause_major_slice")).toBe(1);
		expect(latencyCount(stats!, "pause_backstop")).toBe(1);
		expect(latencyCount(stats!, "mark_step")).toBe(0);
	});

	it("records complete, unnested pauses across automatic and explicit major work", () => {
		const invocation = resolveHarnessExecutionInvocation(profileBinary);
		const capture = path.join(outDir, "capture.bin");
		const profileEnv = {
			...process.env,
			MAL_GC_STRESS: "0",
			MAL_GC_MAJOR_EVERY: "1",
			MAL_PROFILE_IDENTITY: "a".repeat(64),
		};
		const result = spawnSync(invocation.executable, invocation.args, {
			env: { ...profileEnv, MAL_PROFILE_CAPTURE: capture },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.signal || result.stderr || result.stdout).toBe(0);
		expectCompletePauses(capture);
		const incrementalCapture = path.join(outDir, "incremental.bin");
		const incremental = spawnSync(invocation.executable, [...invocation.args, "0"], {
			env: { ...profileEnv, MAL_PROFILE_CAPTURE: incrementalCapture },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (incremental.error !== undefined) throw incremental.error;
		expect(incremental.status, incremental.signal || incremental.stderr).toBe(0);
		expectCompletePauses(incrementalCapture);
	});
});
