import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

const fixture = "tests/local/static-store-hit-barriers.js";
/** At least nine fields of 16,384 slots in each of 12 rounds. */
const FIELD_STORES = 9 * 16_384 * 12;
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-static-store-hit-barriers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function statistics(stderr: string): (name: string) => number {
	return (name) =>
		Number(stderr.match(new RegExp(`(?:^|\\s)${name}=([0-9]+)(?=\\s|$)`, "m"))?.[1]);
}

describe("static store hits under incremental collection", () => {
	const binaries = new Map<string, string>();

	beforeAll(() => {
		for (const compiled of [true, false]) {
			binaries.set(
				compiled ? "compiled" : "interpreted",
				buildNativeBinary({
					fixture,
					name: compiled ? "static-store-hit-barriers" : "static-store-hit-barriers-ni",
					compiled,
					outDir,
					environment: { ...process.env, MAL_PERF_STATS: "1" },
				}),
			);
		}
	}, 600_000);

	// Without helper threads every marking step falls at the same place of the program, so
	// a barrier that is missing there fails each time.
	it.each(
		["compiled", "interpreted"].flatMap((mode) => [
			{ mode, helpers: "0", threshold: "1048576", majorEvery: "1" },
			{ mode, helpers: "1", threshold: "262144", majorEvery: "2" },
		]),
	)(
		"keeps stored references alive and Numbers exact while marking runs ($mode, helper threads $helpers)",
		({ mode, helpers, threshold, majorEvery }) => {
			const invocation = resolveHarnessExecutionInvocation(binaries.get(mode)!);
			const result = spawnSync(invocation.executable, invocation.args, {
				env: {
					...process.env,
					MAL_GC_STRESS: "0",
					MAL_GC_HELPERS: helpers,
					MAL_GC_THRESHOLD: threshold,
					MAL_GC_MAJOR_EVERY: majorEvery,
					MAL_GC_VERIFY: "1",
					MAL_GC_STATS: "1",
					MAL_PERF_STATS: "1",
				},
				encoding: "utf8",
				timeout: scaledNativeRunTimeoutMs(120_000),
			});
			if (result.error !== undefined) throw result.error;
			expect(result.status, result.stderr || result.stdout).toBe(0);
			assertExactLines(result.stdout, ["static-store-hit-barriers PASS"]);
			const counter = statistics(result.stderr);
			// No SATB count is asserted: a store logs only an old value that marking has
			// not reached yet, and how far helper threads have marked when each major
			// starts varies between runs. The fixture's checks and MAL_GC_VERIFY catch a
			// missing record.
			expect(counter("cycles"), result.stderr).toBeGreaterThan(0);
			expect(counter("remembered_owners"), result.stderr).toBeGreaterThan(0);
			// Compiled code counts no hit, so what shows them is how few of the stores missed.
			expect(counter("store_fallbacks"), result.stderr).toBeLessThan(FIELD_STORES / 100);
		},
	);
});
