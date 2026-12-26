import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createTestSuitePlan } from "../scripts/test-suite-planning.ts";

const root = path.resolve(import.meta.dirname, "..");

function runSuite(...args: Array<string>): string {
	return runSuiteWithEnvironment({}, ...args);
}

function runSuiteWithEnvironment(
	environment: NodeJS.ProcessEnv,
	...args: Array<string>
): string {
	return execFileSync(process.execPath, ["scripts/test-suite.ts", ...args], {
		cwd: root,
		encoding: "utf8",
		env: {
			...process.env,
			MALIGATOR_DRIVER_PACK: undefined,
			MALIGATOR_RUNTIME_PACK: undefined,
			MALIGATOR_SANITIZER_RUNTIME_PACK: undefined,
			...environment,
		},
	});
}

function planSuiteWithEnvironment(
	environment: NodeJS.ProcessEnv,
	...args: Array<string>
) {
	const plan = createTestSuitePlan(args, {
		...process.env,
		MALIGATOR_DRIVER_PACK: undefined,
		MALIGATOR_RUNTIME_PACK: undefined,
		MALIGATOR_SANITIZER_RUNTIME_PACK: undefined,
		...environment,
	});
	return plan.options.list ? plan.list() : JSON.stringify(plan.json());
}

function planSuite(...args: Array<string>): string {
	return planSuiteWithEnvironment({}, ...args);
}

function stageInvocation(output: string, stage: string): string {
	const lines = output.split("\n");
	const index = lines.findIndex((line) => line === `${stage}:`);
	if (index < 0) throw new Error(`missing stage ${stage}`);
	return lines[index + 1] ?? "";
}

function simulateSuiteStages(
	stages: Array<{ durationMs: number; status: number; output?: string }>,
	policy: "bail" | "complete" = "bail",
	options: {
		runs?: number;
		lane?: string;
		changeSource?: boolean;
		nativeRemainder?: boolean;
		fullOutput?: boolean;
	} = {},
) {
	const directory = mkdtempSync(path.join(os.tmpdir(), "maligator-smoke-budget-"));
	try {
		for (const entry of ["scripts", "tests", "packages", "package-lock.json"]) {
			symlinkSync(path.join(root, entry), path.join(directory, entry));
		}
		mkdirSync(path.join(directory, "src", "test262"), { recursive: true });
		mkdirSync(path.join(directory, "runtime", "rust"), { recursive: true });
		for (const file of [
			"atomic-file.ts",
			"build-flags.ts",
			"cache-management.ts",
			"cache-root.ts",
			"command-progress.ts",
			"file-tree.ts",
			"generated-source.ts",
			"process-scratch.ts",
			"process-state.ts",
			"test-telemetry.ts",
			"test262/constants.ts",
			"worker-budget.ts",
		]) {
			symlinkSync(path.join(root, "src", file), path.join(directory, "src", file));
		}
		writeFileSync(path.join(directory, "src", "input.ts"), "export {};\n");
		writeFileSync(path.join(directory, ".gitignore"), ".cache/\ncache/\n");
		writeFileSync(path.join(directory, "input.ts"), "export const value = 1;\n");
		execFileSync("git", ["init", "--quiet"], { cwd: directory });
		const run = () =>
			spawnSync(
				process.execPath,
				[
					// Keep the gate's report root inside this disposable fixture.
					"--preserve-symlinks-main",
					"--import",
					path.join(root, "tests/fixtures/test-suite-clock.mts"),
					path.join(directory, "scripts/test-suite.ts"),
					options.nativeRemainder ? "full" : "smoke",
					"--workers",
					"4",
					"--policy",
					policy,
					...(options.lane === undefined ? [] : ["--lane", options.lane]),
					...(options.nativeRemainder ? ["--native-remainder"] : []),
					...(options.fullOutput ? ["--full-output"] : []),
				],
				{
					cwd: directory,
					encoding: "utf8",
					env: {
						...process.env,
						CC: "cc",
						GITHUB_ACTIONS: "false",
						MALIGATOR_CACHE_DIR: path.join(directory, "cache"),
						MAL_TEST_SUITE_FAKE_STAGES: JSON.stringify(stages),
						MAL_TEST_SUITE_SOURCE_CHANGE: options.changeSource ? "1" : "0",
					},
				},
			);
		let result = run();
		for (let index = 1; index < (options.runs ?? 1); index++) result = run();
		if (result.error !== undefined) throw result.error;
		const latestReport = path.join(
			directory,
			`.cache/mal-build/test-suite/report-${options.nativeRemainder ? "full-native-remainder" : "smoke"}${options.lane === undefined ? "" : `-${options.lane}`}.json`,
		);
		if (!existsSync(latestReport)) throw new Error(result.stderr);
		const report = JSON.parse(readFileSync(latestReport, "utf8")) as {
			runId: string;
			complete: boolean;
			passed: boolean;
			source: { consistent: boolean | null };
			scope: { coversEntireTier: boolean };
			stages: Array<{ name: string; status: number; outputPath: string | null }>;
		};
		const retained = readdirSync(
			path.join(directory, ".cache/mal-build/test-suite/runs"),
		).map(
			(id) =>
				JSON.parse(
					readFileSync(
						path.join(directory, ".cache/mal-build/test-suite/runs", id, "report.json"),
						"utf8",
					),
				) as typeof report,
		);
		return {
			status: result.status,
			stderr: result.stderr,
			report,
			retained,
			stageOutput: report.stages.map(({ outputPath }) =>
				outputPath === null
					? null
					: readFileSync(path.join(directory, outputPath), "utf8"),
			),
			fullSmokeStamp: existsSync(path.join(directory, "cache/v1/test-suite-smoke.json")),
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("test suite planner", () => {
	it("validates and lists every cumulative tier without executing it", () => {
		const smoke = planSuite("smoke", "--list");
		const check = planSuite("check", "--list");
		const full = runSuite("full", "--list");

		expect(smoke).toContain("smoke: Test262 cross-section");
		expect(smoke).not.toContain("check: native normal");
		expect(smoke).not.toContain("check: native sanitizer-primary");
		expect(smoke).toContain("tests/native/cli-run.test.ts");
		expect(smoke).not.toContain("tests/native/drivers.test.ts");
		expect(smoke).not.toContain("tests/assets.test.ts");
		expect(check).toContain("smoke: Test262 cross-section");
		expect(check).toContain("check: unit complement");
		expect(check).toContain("tests/assets.test.ts");
		expect(check).toContain("tests/native/drivers.test.ts");
		expect(check).toContain("check: native normal");
		expect(check).toContain("check: native sanitizer-primary");
		expect(stageInvocation(check, "check: native normal")).toContain(
			"npm run test:native",
		);
		expect(stageInvocation(check, "check: native normal")).toContain(
			"tests/native/allocation-sinking.test.ts",
		);
		expect(stageInvocation(check, "check: native sanitizer-primary")).toContain(
			"npm run test:sanitize",
		);
		expect(stageInvocation(check, "check: native sanitizer-primary")).toContain(
			"tests/native/runtime-mechanics.test.ts",
		);
		for (const compilerMatrix of [
			"tests/native/static-data-query.test.ts",
			"tests/native/static-primitive-operations.test.ts",
		]) {
			expect(stageInvocation(check, "check: native normal")).toContain(compilerMatrix);
			expect(stageInvocation(check, "check: native sanitizer-primary")).not.toContain(
				compilerMatrix,
			);
		}
		expect(check).not.toContain("full: self-hosted CLI");
		expect(full).toContain("smoke: Test262 cross-section");
		expect(full).toContain("check: native normal");
		expect(full).toContain("check: native sanitizer-primary");
		expect(full).toContain("full: self-hosted CLI");
		expect(full).toContain("npm run test:unit:full-only");
		expect(full).toContain("tests/toolchain.test.ts");
		expect(full).toContain("full: Test262 compiled normal corpus");
		expect(full).toContain("full: Test262 GC high-risk spine");
		expect(stageInvocation(full, "full: Test262 GC high-risk spine")).toMatch(
			/^(?=.*--manifest\s+tests\/test-suite-test262-gc\.txt\b)(?=.*--variant\s+strict\b)/,
		);
		expect(full).toContain("full: Test262 GC sloppy-risk spine");
		expect(stageInvocation(full, "full: Test262 GC sloppy-risk spine")).toMatch(
			/^(?=.*--manifest\s+tests\/test-suite-test262-gc-sloppy\.txt\b)(?=.*--variant\s+sloppy\b)/,
		);
		expect(stageInvocation(full, "full: Test262 GC high-risk spine")).not.toContain(
			"tests/test-suite-test262-check.txt",
		);
		expect(full).toContain("full: WPT compiled normal");
		expect(full).toContain("full: WPT focused GC verification");
		expect(full).toContain("full: remaining: native normal");
		expect(full).toContain("full: remaining: native sanitizer-primary");
		expect(stageInvocation(full, "full: remaining: native normal")).toContain(
			"tests/native/shadow-realm.test.ts",
		);
		expect(stageInvocation(full, "full: remaining: native normal")).toContain(
			"tests/native/intl-features.test.ts",
		);
		for (const profile of [
			"tests/native/symbol-metadata-profiles.test.ts",
			"tests/native/string-raw-profiles.test.ts",
			"tests/native/string-call-profiles.test.ts",
		]) {
			expect(check).not.toContain(profile);
			expect(stageInvocation(full, "full: remaining: native normal")).toContain(profile);
			expect(
				stageInvocation(full, "full: remaining: native sanitizer-primary"),
			).not.toContain(profile);
		}
		expect(
			stageInvocation(full, "full: remaining: native sanitizer-primary"),
		).not.toContain("tests/native/shadow-realm.test.ts");
		expect(stageInvocation(full, "full: remaining: native sanitizer-primary")).toContain(
			"tests/native/allocation-failure.test.ts",
		);
		expect(stageInvocation(full, "full: remaining: native sanitizer-primary")).toContain(
			"tests/native/async-generator-direct-promise.test.ts",
		);
		expect(stageInvocation(smoke, "smoke: TypeScript")).toMatch(
			/\bnpm\s+run\s+type-check\s*$/,
		);
		expect(smoke).not.toContain("tests/fixtures/maligator-test");
	});

	it("publishes exact sandbox and CPU requirements without a global lock", () => {
		const check = JSON.parse(planSuite("check", "--plan=json")) as {
			approval: string;
			requirements: { capabilities: Record<string, boolean> };
			coordination: { performanceLock: boolean; deferWhenBusy: boolean };
			stages: Array<{ name: string; requirements: { cpu: string } }>;
		};
		const full = JSON.parse(planSuite("full", "--plan=json")) as {
			approval: string;
		};

		expect(check.approval).toBe("none");
		expect(check.requirements.capabilities.loopbackListen).toBe(true);
		expect(check.requirements.capabilities.userCacheWrite).toBe(true);
		expect(check.requirements.capabilities.npmCacheWrite).toBe(true);
		expect(check.requirements.capabilities.cargoCacheWrite).toBe(true);
		expect(check.coordination).toEqual({
			inspectCpuBeforeHeavyWork: true,
			deferWhenBusy: true,
			performanceLock: false,
		});
		expect(
			check.stages.find((stage) => stage.name === "smoke: TypeScript")?.requirements.cpu,
		).toBe("light");
		expect(full.approval).toBe("explicit");
	});

	it("partitions check into disjoint CI lanes and shards with complete canonical coverage", () => {
		type LaneSelection = { lane: string; shard?: number; shards?: number };
		const workflow = parse(
			readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"),
		) as {
			jobs: Record<
				string,
				{
					steps?: Array<{ run?: string }>;
					needs?: Array<string>;
					strategy?: { matrix: { arch?: Array<string>; part?: Array<LaneSelection> } };
				}
			>;
		};
		type PlannedStage = {
			name: string;
			parent: string;
			files: Array<string>;
			invocation: string;
		};
		const complete = JSON.parse(planSuite("check", "--plan=json")) as {
			stages: Array<PlannedStage>;
		};
		const qualityLanes =
			workflow.jobs["linux-quality"]?.steps?.flatMap(({ run }) =>
				Array.from(
					(run ?? "")
						.replace(/\\\r?\n/g, " ")
						.matchAll(
							/\bnpm\s+run\s+test:check\s+--\s+[^\r\n;]*?--lane(?:=|\s+)([\w-]+)(?=\s|$)/g,
						),
					([, lane]) => lane!,
				),
			) ?? [];
		expect(
			qualityLanes,
			"expected exactly one test:check --lane invocation in linux-quality",
		).toHaveLength(1);
		const arch = process.arch === "arm64" ? "arm64" : "x64";
		const checkJobs = workflow.jobs["linux-check"]?.needs ?? [];
		const lanes: Array<LaneSelection> = [
			{ lane: qualityLanes[0]! },
			...checkJobs.flatMap((job) => {
				const matrix = workflow.jobs[job]?.strategy?.matrix;
				return matrix?.arch?.includes(arch) ? (matrix.part ?? []) : [];
			}),
		];
		const selected = lanes.flatMap(({ lane, shard, shards }) => {
			const plan = JSON.parse(
				planSuite(
					"check",
					"--lane",
					lane,
					...(shards === undefined ? [] : ["--shard", `${shard}/${shards}`]),
					"--plan=json",
				),
			) as { scope: { coversEntireTier: boolean }; stages: Array<PlannedStage> };
			expect(plan.scope.coversEntireTier).toBe(false);
			return plan.stages;
		});
		expect(new Set(selected.map((stage) => stage.name)).size).toBe(selected.length);
		for (const stage of complete.stages) {
			const parts = selected.filter((candidate) => candidate.parent === stage.name);
			expect(parts.length, stage.name).toBeGreaterThan(0);
			expect(parts.flatMap((part) => part.files).sort(), stage.name).toEqual(
				[...stage.files].sort(),
			);
			if (stage.files.length === 0)
				expect(parts.map((part) => part.invocation)).toEqual([stage.invocation]);
		}
		expect(new Set(selected.map((stage) => stage.parent))).toEqual(
			new Set(complete.stages.map((stage) => stage.name)),
		);
	});

	it("divides a lane's test files across shards without changing the stage commands", () => {
		const plan = (...args: Array<string>) =>
			JSON.parse(planSuite("full", "--native-remainder", ...args, "--plan=json")) as {
				shard: { index: number; count: number } | null;
				stages: Array<{
					name: string;
					parent: string;
					files: Array<string>;
					invocation: string;
				}>;
			};
		const whole = plan("--lane", "sanitizer");
		const shards = [1, 2, 3].map((index) =>
			plan("--lane", "sanitizer", "--shard", `${index}/3`),
		);
		expect(shards.map((shard) => shard.shard)).toEqual([
			{ index: 1, count: 3 },
			{ index: 2, count: 3 },
			{ index: 3, count: 3 },
		]);
		const files = shards.flatMap((shard) => shard.stages.flatMap((stage) => stage.files));
		expect(new Set(files).size).toBe(files.length);
		expect(files.sort()).toEqual(whole.stages.flatMap((stage) => stage.files).sort());
		for (const stage of shards.flatMap((shard) => shard.stages)) {
			expect(whole.stages.find(({ parent }) => parent === stage.parent)?.files).toEqual(
				expect.arrayContaining(stage.files),
			);
			expect(stage.invocation).toContain("npm run test:sanitize");
		}
		expect(plan("--lane", "sanitizer", "--shard", "2/3")).toEqual(shards[1]);
	});

	it("selects a shard's files independently of the sanitizer worker count", () => {
		const files = (...args: Array<string>) =>
			(
				JSON.parse(
					planSuite(
						"full",
						"--native-remainder",
						"--lane",
						"sanitizer",
						"--workers",
						"3",
						"--shard",
						"1/2",
						...args,
						"--plan=json",
					),
				) as { stages: Array<{ files: Array<string> }> }
			).stages.flatMap((stage) => stage.files);
		expect(files("--sanitizer-workers", "1")).toEqual(files());
	});

	it("gives a serial sanitizer override every build job even with a prepared pack", () => {
		const plan = JSON.parse(
			runSuiteWithEnvironment(
				{ MALIGATOR_SANITIZER_RUNTIME_PACK: "sanitizer/pack.json" },
				"full",
				"--native-remainder",
				"--lane",
				"sanitizer",
				"--workers",
				"3",
				"--sanitizer-workers",
				"1",
				"--plan=json",
			),
		) as {
			workers: number;
			nativeRemainder: boolean;
			stages: Array<{
				files: Array<string>;
				workers: unknown;
				environment: Record<string, string>;
			}>;
		};
		expect(plan.nativeRemainder).toBe(true);
		const [stage] = plan.stages;
		expect(stage!.files.length).toBeGreaterThan(1);
		expect(stage!.workers).toEqual({
			testWorkers: 1,
			childBuildJobs: plan.workers,
			sharedBuildJobs: 0,
			preparationBuildJobs: plan.workers,
		});
		expect(stage!.environment).toMatchObject({
			MALIGATOR_RUNTIME_PACK: "sanitizer/pack.json",
			MAL_SANITIZER_WORKERS: "1",
			MAL_BUILD_JOBS: String(plan.workers),
			CARGO_BUILD_JOBS: String(plan.workers),
		});
	});

	it.each([3, 4])(
		"uses the %i-worker budget in both prepared native stages",
		(workers) => {
			const plan = JSON.parse(
				planSuiteWithEnvironment(
					{
						GITHUB_ACTIONS: "true",
						MALIGATOR_NATIVE_SHARED_RESTORED: "present",
						MALIGATOR_RUNTIME_PACK: "native/pack.json",
						MALIGATOR_SANITIZER_RUNTIME_PACK: "sanitizer/pack.json",
					},
					"check",
					"--workers",
					String(workers),
					"--plan=json",
				),
			) as {
				workers: number;
				stages: Array<{ name: string; workers: unknown; environment: NodeJS.ProcessEnv }>;
			};
			for (const name of ["check: native normal", "check: native sanitizer-primary"]) {
				const stage = plan.stages.find((candidate) => candidate.name === name)!;
				expect(stage.workers).toEqual({
					testWorkers: plan.workers,
					childBuildJobs: 1,
					sharedBuildJobs: 0,
					preparationBuildJobs: plan.workers,
				});
				expect(stage.environment).toMatchObject({
					MAL_TEST_WORKERS: String(plan.workers),
					MAL_SANITIZER_WORKERS: String(plan.workers),
					MAL_BUILD_JOBS: "1",
				});
			}
		},
	);

	it("selects the complete native remainder without repeating check or standards coverage", () => {
		const filesIn = (...args: Array<string>) => {
			const plan = JSON.parse(planSuite(...args, "--plan=json")) as {
				approval: string;
				scope: { coversEntireTier: boolean };
				stages: Array<{ kind: string; files: Array<string> }>;
			};
			return {
				plan,
				files: plan.stages.flatMap((stage) =>
					stage.kind === "native" ? stage.files : [],
				),
			};
		};
		const check = filesIn("check").files;
		const full = filesIn("full").files;
		const remaining = filesIn("full", "--native-remainder");
		expect(remaining.plan.approval).toBe("none");
		expect(remaining.plan.scope.coversEntireTier).toBe(false);
		expect(remaining.plan.stages.every((stage) => stage.kind === "native")).toBe(true);
		// test:leak selects its fixture inside package.json rather than in the invocation.
		const leak = process.platform === "darwin" ? ["tests/native/leak.test.ts"] : [];
		const selected = [...check, ...remaining.files];
		expect(new Set(selected).size).toBe(selected.length);
		expect(selected.sort()).toEqual(full.sort());
		const nativeDirectories = [
			"tests/native",
			...readdirSync(path.join(root, "packages"))
				.map((name) => `packages/${name}/tests/native`)
				.filter((directory) => existsSync(path.join(root, directory))),
		];
		const allNative = nativeDirectories
			.flatMap((directory) =>
				readdirSync(path.join(root, directory), { recursive: true, encoding: "utf8" })
					.filter((file) => file.endsWith(".test.ts"))
					.map((file) => `${directory}/${file.split(path.sep).join("/")}`),
			)
			.filter((file) => file !== "tests/native/leak.test.ts");
		expect([...selected, ...leak].sort()).toEqual([...allNative, ...leak].sort());
	});

	it("retains a remainder verdict without warming smoke or claiming a full gate pass", () => {
		const result = simulateSuiteStages(
			Array.from({ length: process.platform === "darwin" ? 3 : 2 }, () => ({
				durationMs: 1,
				status: 0,
			})),
			"complete",
			{ nativeRemainder: true },
		);
		expect(result.status).toBe(0);
		expect(result.report.passed).toBe(true);
		expect(result.report.scope.coversEntireTier).toBe(false);
		expect(result.fullSmokeStamp).toBe(false);
	});

	it.each([
		["--lane", "unknown"],
		["--lane", "quality", "--lane", "native"],
		["--lane", "sanitizer"],
		["--native-remainder"],
		["--shard", "1/2"],
		["--lane", "quality", "--shard", "3/2"],
		["--lane", "quality", "--shard", "1/2", "--shard", "2/2"],
	])("rejects invalid or empty smoke selections %j", (...args) => {
		expect(() => planSuite("smoke", ...args, "--plan=json")).toThrow();
	});

	it.each([
		{ args: ["full", "--lane", "unknown"], message: "--lane requires one of" },
		{
			args: ["check", "--workers", "0"],
			message: "--workers must be a positive integer",
		},
	])(
		"reports invalid CLI arguments $args with an unsuccessful exit",
		({ args, message }) => {
			const result = spawnSync(
				process.execPath,
				["scripts/test-suite.ts", ...args, "--plan=json"],
				{ cwd: root, encoding: "utf8" },
			);
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain(message);
			expect(result.stdout).toContain("usage: node scripts/test-suite.ts");
		},
	);

	it("retains prior reports when publishing a new latest report", () => {
		const result = simulateSuiteStages(
			Array.from({ length: 5 }, () => ({ durationMs: 1, status: 0 })),
			"bail",
			{ runs: 2 },
		);
		expect(result.retained).toHaveLength(2);
		expect(new Set(result.retained.map((report) => report.runId)).size).toBe(2);
		expect(result.retained.every((report) => report.complete && report.passed)).toBe(
			true,
		);
		expect(result.retained).toContainEqual(result.report);
	});

	it("rejects successful stages when their source changed during execution", () => {
		const result = simulateSuiteStages(
			Array.from({ length: 5 }, () => ({ durationMs: 1, status: 0 })),
			"bail",
			{ changeSource: true },
		);
		expect(result.status).toBe(1);
		expect(result.report.complete).toBe(true);
		expect(result.report.passed).toBe(false);
		expect(result.report.source.consistent).toBe(false);
		expect(result.stderr).toContain("source changed during verification");
	});

	it("does not warm the full smoke stamp after a partial lane", () => {
		const result = simulateSuiteStages(
			[
				{ durationMs: 1, status: 0 },
				{ durationMs: 1, status: 0 },
			],
			"bail",
			{ lane: "quality" },
		);
		expect(result.status).toBe(0);
		expect(result.report.passed).toBe(true);
		expect(result.fullSmokeStamp).toBe(false);
	});

	it.each([1, 2, 3, 4])(
		"right-sizes test and build workers within a %i-worker budget",
		(workers) => {
			const plan = JSON.parse(
				planSuiteWithEnvironment(
					{ GITHUB_ACTIONS: "false" },
					"check",
					"--workers",
					String(workers),
					"--plan=json",
				),
			) as {
				workers: number;
				smokeBudget: { nominalWorkers: number; warmMs: number; coldMs: number };
				stages: Array<{
					name: string;
					kind: string;
					workers: {
						testWorkers: number;
						childBuildJobs: number;
						sharedBuildJobs: number;
						preparationBuildJobs: number;
					};
					environment: NodeJS.ProcessEnv;
				}>;
			};
			expect(plan.workers).toBe(Math.min(workers, os.availableParallelism()));
			const [warmMs, coldMs] = (
				{
					1: [80_000, 3_600_000],
					2: [40_000, 1_800_000],
					3: [26_667, 1_200_000],
					4: [20_000, 900_000],
				} as Record<number, [number, number]>
			)[plan.workers]!;
			expect(plan.smokeBudget).toEqual({ nominalWorkers: 4, warmMs, coldMs });
			for (const stage of plan.stages) {
				expect(stage.environment.MALIGATOR_WORKERS).toBe(String(plan.workers));
				expect(stage.environment.MAL_TEST_WORKERS).toBe(
					String(stage.workers.testWorkers),
				);
				expect(stage.environment.MAL_PREPARATION_BUILD_JOBS).toBe(String(plan.workers));
				expect(
					stage.workers.testWorkers * stage.workers.childBuildJobs +
						stage.workers.sharedBuildJobs,
				).toBeLessThanOrEqual(plan.workers);
				expect(stage.workers.preparationBuildJobs).toBe(plan.workers);
			}
			for (const name of ["check: native normal", "check: native sanitizer-primary"]) {
				const stage = plan.stages.find((candidate) => candidate.name === name)!;
				if (
					(process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) ||
					(process.platform === "darwin" && process.arch === "arm64")
				) {
					expect(stage.workers.testWorkers).toBe(plan.workers);
				}
				expect(stage.environment).toMatchObject({
					MAL_BUILD_JOBS: String(stage.workers.childBuildJobs),
					CARGO_BUILD_JOBS: String(stage.workers.childBuildJobs),
					MAL_SANITIZER_WORKERS: String(stage.workers.testWorkers),
				});
			}
			const smokeNative = plan.stages.find(
				(stage) => stage.name === "smoke: native normal",
			)!;
			expect(smokeNative.workers).toEqual({
				testWorkers: 1,
				childBuildJobs: plan.workers,
				sharedBuildJobs: 0,
				preparationBuildJobs: plan.workers,
			});
			expect(smokeNative.environment.MAL_BUILD_JOBS).toBe(String(plan.workers));
			expect(smokeNative.environment.MAL_NATIVE_PREWARM).toBe("0");
		},
	);

	it("reaches WPT after successful cold builds consume ten minutes", () => {
		const result = simulateSuiteStages(
			[22_400, 13_800, 104_000, 460_100, 60_000].map((durationMs) => ({
				durationMs,
				status: 0,
			})),
		);
		expect(result.status).toBe(0);
		expect(result.report.complete).toBe(true);
		expect(result.report.stages.at(-1)?.name).toBe("smoke: WPT cross-section");
	});

	it("still stops before the next stage when the cold fuse expires", () => {
		const result = simulateSuiteStages([{ durationMs: 3_600_001, status: 0 }]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("smoke fuse expired before all stages started");
		expect(result.report.complete).toBe(false);
		expect(result.report.stages.map((stage) => stage.name)).toEqual([
			"smoke: TypeScript",
		]);
	});

	it("shows a bounded failure excerpt and retains the complete stage log", () => {
		const output = `first diagnostic\n${"fixture output\n".repeat(4096)}last diagnostic\n`;
		const result = simulateSuiteStages([{ durationMs: 1, status: 1, output }]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("exited with status 1");
		expect(result.stderr).toContain("first diagnostic");
		expect(result.stderr).toContain("last diagnostic");
		expect(Buffer.byteLength(result.stderr)).toBeLessThan(8 * 1024);
		expect(result.stageOutput).toEqual([output]);
		expect(result.report.complete).toBe(false);
		expect(result.report.stages).toMatchObject([
			{ name: "smoke: TypeScript", status: 1 },
		]);
	});

	it("streams complete stage diagnostics with --full-output", () => {
		const output = "fixture output\n".repeat(4096);
		const result = simulateSuiteStages([{ durationMs: 1, status: 1, output }], "bail", {
			fullOutput: true,
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(output);
	});

	it("finishes coverage under complete policy while reporting a cold fuse failure", () => {
		const result = simulateSuiteStages(
			[3_600_001, 0, 0, 0, 0].map((durationMs) => ({ durationMs, status: 0 })),
			"complete",
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("smoke fuse exceeded");
		expect(result.report.complete).toBe(true);
		expect(result.report.stages.at(-1)?.name).toBe("smoke: WPT cross-section");
	});

	it.each(["0", "-1", "1.5", "many"])(
		"rejects --workers %s before execution",
		(workers) => {
			expect(() => planSuite("check", "--workers", workers, "--plan=json")).toThrow();
		},
	);

	it.each(["smoke", "check", "full"])(
		"omits only quality stages from the %s plan and records the missing coverage",
		(tier) => {
			const complete = JSON.parse(planSuite(tier, "--plan=json")) as {
				stages: Array<{ name: string; kind: string; invocation: string }>;
			};
			const selected = JSON.parse(
				planSuite(tier, "--exclude-quality", "--plan=json"),
			) as {
				scope: { coversEntireTier: boolean; excludedStages: Array<string> };
				stages: typeof complete.stages;
			};
			expect(selected.stages).toEqual(
				complete.stages.filter((stage) => stage.kind !== "quality"),
			);
			expect(selected.scope.coversEntireTier).toBe(false);
			expect(selected.scope.excludedStages).toContain("smoke: TypeScript");
			expect(
				selected.stages.some((stage) =>
					/npm run (type-check|lint:ci)/.test(stage.invocation),
				),
			).toBe(false);
			expect(
				selected.stages.some((stage) => stage.invocation.includes("scripts/test262.ts")),
			).toBe(true);
		},
	);

	it("preserves explicit baselines in a full JSON plan captured through a pipe", () => {
		const baseline = path.resolve(".cache/explicit-test262-baseline.json");
		const plan = JSON.parse(
			runSuite("full", "--test262-baseline", baseline, "--plan=json"),
		) as {
			test262Baseline: string;
			stages: Array<{ invocation: string }>;
		};
		expect(plan.test262Baseline).toBe(baseline);
		const standards = plan.stages.filter((stage) =>
			stage.invocation.includes("scripts/test262.ts"),
		);
		expect(standards.length).toBeGreaterThan(1);
		for (const stage of standards)
			expect(stage.invocation).toContain(`--baseline ${baseline}`);
	});

	it("does not populate build caches while planning", () => {
		const parent = mkdtempSync(path.join(os.tmpdir(), "maligator-plan-"));
		try {
			const cache = path.join(parent, "cache");
			const plan = JSON.parse(
				runSuiteWithEnvironment(
					{ MALIGATOR_CACHE_DIR: cache, GITHUB_ACTIONS: "false" },
					"check",
					"--exclude-quality",
					"--plan=json",
					"--workers",
					"4",
				),
			) as {
				workers: number;
				scope: { coversEntireTier: boolean; excludedStages: Array<string> };
				stages: Array<{
					name: string;
					workers: { testWorkers: number; preparationBuildJobs: number };
				}>;
			};
			expect(existsSync(cache)).toBe(false);
			expect(plan.scope.coversEntireTier).toBe(false);
			expect(plan.scope.excludedStages).toContain("smoke: TypeScript");
			expect(plan.stages.some(({ name }) => name === "smoke: TypeScript")).toBe(false);
			const native = plan.stages.find((stage) => stage.name === "check: native normal")!;
			expect(native.workers.preparationBuildJobs).toBe(plan.workers);
			if (
				(process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) ||
				(process.platform === "darwin" && process.arch === "arm64")
			) {
				expect(native.workers.testWorkers).toBe(plan.workers);
			}
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	it("keeps telemetry out of the printed invocation identity", () => {
		const smoke = planSuite("smoke", "--list");
		expect(smoke).not.toContain("MAL_TEST_TELEMETRY_DIR");
	});
});
