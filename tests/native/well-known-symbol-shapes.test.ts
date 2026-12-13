import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/well-known-symbol-shapes.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-well-known-symbol-shapes-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function tableInserts(binary: string, literals: number): number {
	const result = spawnSync(binary, [String(literals)], {
		env: { ...process.env, MAL_PERF_STATS: "1" },
		encoding: "utf-8",
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
	assertResultPass(result.stdout);
	const line = result.stderr
		.split("\n")
		.find((candidate) => candidate.startsWith("[perf-table-stats]"));
	return Number(line?.match(/\supsert_inserts=([0-9]+)/)?.[1] ?? -1);
}

function assertPassesWithAndWithoutStress(binary: string): void {
	assertResultPass(runToStdout(binary));
	assertResultPass(runToStdout(binary, { env: STRESS_ENV }));
}

describe("well-known symbols in ordinary object shapes", () => {
	let counted: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		counted = buildBackendPairFromOneProgramImage({
			fixture,
			name: "well-known-symbol-shapes",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`reaches every protocol through literal and assigned symbols in ${mode} mode`, () => {
			assertPassesWithAndWithoutStress(counted[mode]);
		});
	}

	it("reaches every protocol with locked primordials", () => {
		const locked = buildBackendPairFromOneProgramImage({
			fixture,
			name: "well-known-symbol-shapes-locked",
			outDir,
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
		});
		assertPassesWithAndWithoutStress(locked.compiled);
		assertPassesWithAndWithoutStress(locked.interpreted);
	}, 600_000);

	it("creates iterable literals without overflow table inserts", () => {
		const literals = 20_000;
		const idle = tableInserts(counted.compiled, 0);
		const busy = tableInserts(counted.compiled, literals);
		expect(idle).toBeGreaterThanOrEqual(0);
		expect(busy - idle).toBeLessThan(0.25 * literals);
	});
});
