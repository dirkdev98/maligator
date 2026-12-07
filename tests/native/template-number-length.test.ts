import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

describe("templates over Numbers", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-template-number-length-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("measures every Number spelling like the built string in production builds", () => {
		const fixture = "tests/local/template-number-length.js";
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "template-number-length",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	});

	it("builds a template with Number parts as one string", () => {
		const fixture = "tests/local/template-number-build.js";
		const binary = buildNativeBinary({
			fixture,
			name: "template-number-build",
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const allocations = (count: number) => {
			const result = spawnSync(binary, [String(count)], {
				env: { ...process.env, MAL_PERF_STATS: "1" },
				encoding: "utf-8",
			});
			expect(result.stdout).toBe(
				execFileSync(process.execPath, [fixture, String(count)], { encoding: "utf8" }),
			);
			return Number(
				result.stderr.match(/\[perf-string-allocation-stats\] allocations=([0-9]+)/)?.[1],
			);
		};
		// Spelling the fractional parts separately would allocate up to three strings each.
		expect(allocations(2000) - allocations(1000)).toBeLessThanOrEqual(1000);
	});
});
