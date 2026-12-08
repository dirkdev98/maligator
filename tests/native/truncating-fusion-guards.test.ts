import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import type { ProgramImage } from "../../src/compiler/target/program-image.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/truncating-fusion-guards.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-truncating-fusion-guards-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function truncatingPairCounts(image: ProgramImage, name: string): Array<number> {
	const native = image.native.functions.find(
		(fn) =>
			String.fromCharCode(
				...(image.runtime.stringConstants[fn.body.nameStringIndex] ?? []),
			) === name,
	);
	return (native?.specializations ?? []).flatMap((region) =>
		region.kind === "numeric-fusion" &&
		region.representation === "binary-pairs-truncating-i32"
			? [region.pairs.length]
			: [],
	);
}

describe("truncating fusion over unproved Numbers", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "truncating-fusion-guards",
			production: true,
			outDir,
			mainFile: HOST_MAIN,
			nativeStackRoots: "precise",
			environment: { ...process.env, MAL_PERF_STATS: "1" },
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
		});
	}, 600000);

	it("matches Node for doubles, wrapping sums and coercive operands", () => {
		for (const name of [
			"hashElements",
			"mixElements",
			"shiftTrunc",
			"powerPlusOne",
			"productOr",
			"powerDifference",
		])
			expect(truncatingPairCounts(pair.programImage, name), name).toContain(1);
		for (const name of ["sumPairs", "mixPairs", "powerSum"])
			expect(
				Math.max(0, ...truncatingPairCounts(pair.programImage, name)),
				name,
			).toBeGreaterThan(1);
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	}, 600000);

	it("wraps integer sums and chains beyond int32 without the cold conversion", () => {
		const env = {
			...process.env,
			MAL_PERF_STATS: "1",
			TRUNCATING_FUSION_CASE: "exact-integers",
		};
		const run = spawnSync(pair.compiled, [], { encoding: "utf8", env });
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toBe(
			execFileSync(process.execPath, [fixture], { encoding: "utf8", env }),
		);
		expect(
			run.stderr.match(/\[perf-truncating-fusion\] cold-conversions=(\d+)/)?.[1],
		).toBe("0");
	});
});
