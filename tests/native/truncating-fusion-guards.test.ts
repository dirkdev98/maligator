import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/truncating-fusion-guards.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-truncating-fusion-guards-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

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
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { timeoutMs: 60000 })).toBe(expected);
	}, 600000);

	// A collection at every step makes the other cases' loops take minutes.
	it("keeps integer chains exact while every step collects", () => {
		const env = { TRUNCATING_FUSION_CASE: "exact-integers" };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		for (const binary of [pair.compiled, pair.interpreted])
			expect(
				runToStdout(binary, { env: { ...STRESS_ENV, ...env }, timeoutMs: 60000 }),
			).toBe(expected);
	}, 600000);

	it("wraps integer sums and chains beyond int32 without the cold conversion", () => {
		const env = {
			...process.env,
			MAL_PERF_STATS: "1",
			TRUNCATING_FUSION_CASE: "exact-integers",
		};
		const run = spawnSync(pair.compiled, [], { encoding: "utf8", env });
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toBe(nodeReferenceOutput([fixture], { env }));
		expect(
			run.stderr.match(/\[perf-truncating-fusion\] cold-conversions=(\d+)/)?.[1],
		).toBe("0");
	});
});
