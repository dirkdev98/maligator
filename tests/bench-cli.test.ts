import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { planBenchmark } from "../scripts/bench.ts";

describe("benchmark CLI", () => {
	it.each([
		undefined,
		"closed-compiled",
		"open-compiled",
		"closed-interpreted",
		"open-interpreted",
	])("plans JavaScript v2 against Node with mode %s without running it", (mode) => {
		const plan = planBenchmark([
			"javascript-v2",
			"--runs",
			"5",
			...(mode === undefined ? [] : ["--mode", mode]),
		])!;
		expect(plan.lanes).toEqual(["javascript-v2"]);
		expect(plan.perSnapshot.javascript).toEqual([
			{
				fixture: "bench/javascript-v2.mjs",
				id: "javascript-v2",
				modes:
					mode === undefined
						? [
								"closed-compiled",
								"open-compiled",
								"closed-interpreted",
								"open-interpreted",
							]
						: [mode],
				warmupRounds: 1,
				measuredRounds: 5,
			},
		]);
		expect(plan.updatesBaseline).toBe(false);
	});

	it("keeps the default JavaScript workload on v1", () => {
		const result = spawnSync(process.execPath, ["scripts/bench.ts", "--plan=json"], {
			encoding: "utf8",
		});
		expect(result.status, result.stderr).toBe(0);
		const plan = JSON.parse(result.stdout) as ReturnType<typeof planBenchmark>;
		expect(plan).toBeDefined();
		expect(plan?.lanes).toEqual(["javascript", "http"]);
		expect(plan?.perSnapshot.javascript).toMatchObject([
			{
				fixture: "bench/javascript.mjs",
				id: "javascript-v1",
			},
		]);
	});

	it("plans the full cost of a bounded self-compile comparison without running it", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-bench-plan-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const unusableCache = path.join(directory, "cache-is-a-file");
		writeFileSync(unusableCache, "plan must not lease this cache");
		const result = spawnSync(
			process.execPath,
			[
				"scripts/bench.ts",
				"self-compile",
				"--compare",
				"HEAD",
				"--runs",
				"1",
				"--max-pairs",
				"1",
				"--budget-seconds",
				"600",
				"--plan=json",
			],
			{ encoding: "utf8", env: { ...process.env, MALIGATOR_CACHE_DIR: unusableCache } },
		);
		expect(result.status, result.stderr).toBe(0);
		const plan = JSON.parse(result.stdout) as {
			comparison: Record<string, number>;
			perSnapshot: { selfCompile: unknown };
		};
		expect(plan.comparison).toMatchObject({
			warmupSnapshots: 2,
			maximumMeasuredSnapshots: 2,
			budgetSeconds: 600,
			incompleteExitCode: 2,
		});
		expect(plan.perSnapshot.selfCompile).toEqual({ warmupPairs: 1, measuredPairs: 1 });
		expect(result.stderr).toBe("");
	});

	it("plans a separate routes GC diagnostic after ordinary HTTP pairs", () => {
		const plan = planBenchmark([
			"http",
			"--compare",
			"HEAD",
			"--runs",
			"1",
			"--max-pairs",
			"1",
		])!;
		expect(plan.comparison?.httpGcDiagnostic).toEqual({
			workload: "routes",
			freshPairs: 1,
			afterOrdinaryPairs: true,
		});
	});

	it("prints the selected JavaScript mode and the HTTP diagnostic in a piped plan", () => {
		const result = spawnSync(
			process.execPath,
			[
				"scripts/bench.ts",
				"javascript-v2",
				"http",
				"--compare",
				"HEAD",
				"--mode",
				"open-interpreted",
				"--plan=json",
			],
			{ encoding: "utf8" },
		);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({
			lanes: ["javascript-v2", "http"],
			perSnapshot: { javascript: [{ id: "javascript-v2", modes: ["open-interpreted"] }] },
			comparison: {
				httpGcDiagnostic: { workload: "routes", freshPairs: 1, afterOrdinaryPairs: true },
			},
		});
	});

	it.each([
		[["--budget-seconds", "1"], /--budget-seconds.*require.*--compare/],
		[["--resume", ".cache/missing"], /--resume.*require.*--compare/],
		[["--compare", "HEAD", "--runs", "5", "--max-pairs", "1"], /--max-pairs.*--runs/],
	] as const)(
		"rejects invalid bounded comparison options %j before doing work",
		(args, reason) => {
			const result = spawnSync(process.execPath, ["scripts/bench.ts", ...args], {
				encoding: "utf8",
			});
			expect(result.status, result.error?.message ?? result.stderr).toBe(1);
			expect(result.stderr).toMatch(reason);
			expect(result.stdout).toBe("");
		},
	);
	it.each(["--help", "-h"])(
		"prints help and starts no benchmark lanes for %s",
		(flag) => {
			const result = spawnSync(process.execPath, ["scripts/bench.ts", flag], {
				cwd: process.cwd(),
				encoding: "utf8",
			});

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Usage: node scripts/bench.ts");
			expect(result.stdout).not.toContain("[bench]");
			expect(result.stderr).toBe("");
		},
	);

	it("rejects unknown benchmark families before starting benchmarks", () => {
		const result = spawnSync(process.execPath, ["scripts/bench.ts", "invented"], {
			cwd: process.cwd(),
			encoding: "utf8",
		});

		expect(result.status).not.toBe(0);
		expect(result.stdout).not.toContain("[bench]");
		expect(result.stderr).toContain("unknown benchmark family: invented");
	});
});
