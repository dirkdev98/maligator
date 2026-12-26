import { spawnSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { sanitizerTestEnvironment } from "../src/build-flags.ts";
import { ARTIFACT_STORE_DIRECTORY } from "../src/cache-management.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { CommandProgress, formatCommandDuration } from "../src/command-progress.ts";
import { hashDirectoryTreesCached } from "../src/file-tree.ts";
import {
	readTestTelemetry,
	summarizeTestTelemetry,
	TEST_TELEMETRY_ENV,
} from "../src/test-telemetry.ts";
import type { TestTelemetrySummary } from "../src/test-telemetry.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import {
	nestedTestWorkerAllocation,
	workerBudget,
	workerCount,
	workerEnvironment,
} from "../src/worker-budget.ts";
import {
	commandEnvironmentPlan,
	mergeCommandRequirements,
} from "./command-requirements.ts";
import { plannedNativeTestWorkload } from "./native-test-pack.ts";
import { cleanTestEnvironment } from "./test-environment.ts";
import {
	assertCompleteSelection,
	commandLane,
	describeTestStage,
	lanes,
	selectTestSuiteCommands,
	testFiles,
	testSuiteCatalog,
} from "./test-suite-plan.ts";
import type { Command, Lane, Policy, Tier } from "./test-suite-plan.ts";
import { parseShard, partitionShards, readShardDurations } from "./test-suite-shards.ts";
import type { ShardItem, ShardRequest, ShardSeconds } from "./test-suite-shards.ts";
import {
	captureVerificationSource,
	captureVerificationEnvironment,
} from "./verification-source.ts";

interface StageReport {
	name: string;
	invocation: string;
	startedAt: string;
	durationMs: number;
	status: number | null;
	signal: NodeJS.Signals | null;
	outputPath: string | null;
	telemetry: TestTelemetrySummary;
	workers: StageWorkers;
}

interface StageWorkers {
	testWorkers: number;
	childBuildJobs: number;
	sharedBuildJobs: number;
	preparationBuildJobs: number;
}

const root = path.resolve(import.meta.dirname, "..");
const NOMINAL_SMOKE_WORKERS = 4;
const WARM_SMOKE_FUSE_MS = 20_000;
// The native smoke fixture needs the host pack, and Test262 can prepare its corpus
// and an eval-enabled pack on the same cold run.
const COLD_SMOKE_FUSE_MS = 900_000;

function smokeBudgetForWorkers(workers: number): { warmMs: number; coldMs: number } {
	const divisor = Math.min(workers, NOMINAL_SMOKE_WORKERS);
	return {
		warmMs: Math.ceil((WARM_SMOKE_FUSE_MS * NOMINAL_SMOKE_WORKERS) / divisor),
		coldMs: Math.ceil((COLD_SMOKE_FUSE_MS * NOMINAL_SMOKE_WORKERS) / divisor),
	};
}

const usage = `usage: node scripts/test-suite.ts [smoke|check|full] [options]

Tiers are cumulative: check starts with smoke; full starts with smoke and check.

Commands:
  npm run test:smoke          20-second warm / fifteen-minute cold fuse at four workers
  npm run test:check          canonical developer gate; native cache warmth affects duration
  npm run test:full           exhaustive fail-fast gate; approval required
  npm run test:full:report    exhaustive completion gate; approval required
  npm run test262:report      full Test262 report; approval required
  npm run test:wpt:report     complete compiled/normal curated WPT report
  npm run test:wpt:matrix-report
                              complete WPT backend/GC matrix report

Focused lanes:
  npm run test:unit           pure-TypeScript watch loop
  npm run test:native         native fixture project
  npm run test:sanitize       platform sanitizer project
  npm run test:rust           Rust runtime unit suite
  npm run test262:regressions cumulative curated Test262 selection
  npm run test:wpt -- [args]  curated WPT runner

Options:
  --policy bail|complete  stop at the first failure or finish every stage
  --exclude-quality       omit type-check/lint and report the excluded coverage
  --lane NAME             run one disjoint lane: quality, native, sanitizer, standards, compiler, rust, driver, slow-units
  --native-remainder      full tier's native complement only, including macOS leak checks
                         use --lane remainder to shard normal and sanitizer stages together
  --shard INDEX/COUNT     run one duration-balanced part of the selected --lane
  --driver-case-lines N,...  select allocation cases by their collected source locations
  --shard-weights N,...  give each shard a relative share of the lane (default: equal)
  --test262-baseline PATH  explicit Test262 comparison input for every standards stage
  --workers N             total worker budget (default: half the available CPUs)
  --sanitizer-workers N   concurrent sanitizer test files within that budget
  --full-output           stream full stage output (also used in GitHub Actions)
  --list                  print the exact commands without running them
  --plan=json             print commands and environment requirements as JSON
  -h, --help              show this help

Pass --list through a tier command, for example npm run test:check -- --list.`;

function exitWithUsage(message?: string): never {
	if (message !== undefined) console.error(message);
	console.log(usage);
	process.exit(message === undefined ? 0 : 1);
}

function parseArguments(): {
	tier: Tier;
	policy: Policy;
	list: boolean;
	jsonPlan: boolean;
	excludeQuality: boolean;
	fullOutput: boolean;
	nativeRemainder: boolean;
	lane?: Lane;
	shard?: ShardRequest;
	driverCaseLines?: Array<number>;
	test262Baseline?: string;
	workers: number;
	sanitizerWorkers?: number;
} {
	let tier: Tier = "check";
	let tierSeen = false;
	let policy: Policy = "bail";
	let policySeen = false;
	let list = false;
	let jsonPlan = false;
	let excludeQuality = false;
	let fullOutput = process.env.GITHUB_ACTIONS === "true";
	let nativeRemainder = false;
	let lane: Lane | undefined;
	let shard: ShardRequest | undefined;
	let driverCaseLines: Array<number> | undefined;
	let test262Baseline: string | undefined;
	let workers: number | undefined;
	let sanitizerWorkers: number | undefined;
	let shardWeights: Array<number> | undefined;
	for (let index = 2; index < process.argv.length; index++) {
		const argument = process.argv[index];
		if (argument === "-h" || argument === "--help") exitWithUsage();
		if (argument === "smoke" || argument === "check" || argument === "full") {
			if (tierSeen) exitWithUsage("the test tier may only be specified once");
			tier = argument;
			tierSeen = true;
			continue;
		}
		if (argument === "--policy") {
			if (policySeen) exitWithUsage("--policy may only be specified once");
			const value = process.argv[++index];
			if (value !== "bail" && value !== "complete") {
				exitWithUsage("--policy must be bail or complete");
			}
			policy = value;
			policySeen = true;
			continue;
		}
		if (argument === "--exclude-quality") {
			if (excludeQuality) exitWithUsage("--exclude-quality may only be specified once");
			excludeQuality = true;
			continue;
		}
		if (argument === "--full-output") {
			fullOutput = true;
			continue;
		}
		if (argument === "--lane") {
			const value = process.argv[++index];
			if (lane !== undefined || !lanes.includes(value as Lane)) {
				exitWithUsage(`--lane requires one of: ${lanes.join(", ")}`);
			}
			lane = value as Lane;
			continue;
		}
		if (argument === "--shard") {
			if (shard !== undefined) exitWithUsage("--shard may only be specified once");
			try {
				shard = parseShard(process.argv[++index]);
			} catch (error) {
				exitWithUsage(error instanceof Error ? error.message : String(error));
			}
			continue;
		}
		if (argument === "--driver-case-lines") {
			const value = process.argv[++index] ?? "";
			if (driverCaseLines !== undefined || !/^[1-9]\d*(,[1-9]\d*)*$/.test(value)) {
				exitWithUsage("--driver-case-lines requires comma-separated positive integers");
			}
			driverCaseLines = value.split(",").map(Number);
			if (
				!driverCaseLines.every(Number.isSafeInteger) ||
				new Set(driverCaseLines).size !== driverCaseLines.length
			) {
				exitWithUsage("--driver-case-lines requires unique safe integers");
			}
			continue;
		}
		if (argument === "--native-remainder") {
			if (nativeRemainder) exitWithUsage("--native-remainder may only be specified once");
			nativeRemainder = true;
			continue;
		}
		if (argument === "--test262-baseline") {
			const value = process.argv[++index];
			if (test262Baseline !== undefined || value === undefined || value.startsWith("-")) {
				exitWithUsage("--test262-baseline requires one file path");
			}
			test262Baseline = path.resolve(value);
			continue;
		}
		if (argument === "--workers") {
			if (workers !== undefined) exitWithUsage("--workers may only be specified once");
			const value = process.argv[++index];
			if (value === undefined) exitWithUsage("--workers requires a positive integer");
			try {
				workers = workerCount(value, "--workers", 1);
			} catch (error) {
				exitWithUsage(error instanceof Error ? error.message : String(error));
			}
			continue;
		}
		if (argument === "--sanitizer-workers") {
			if (sanitizerWorkers !== undefined)
				exitWithUsage("--sanitizer-workers may only be specified once");
			const value = process.argv[++index];
			if (value === undefined)
				exitWithUsage("--sanitizer-workers requires a positive integer");
			try {
				sanitizerWorkers = workerCount(value, "--sanitizer-workers", 1);
			} catch (error) {
				exitWithUsage(error instanceof Error ? error.message : String(error));
			}
			continue;
		}
		if (argument === "--shard-weights") {
			if (shardWeights !== undefined)
				exitWithUsage("--shard-weights may only be specified once");
			const value = process.argv[++index] ?? "";
			if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(value)) {
				exitWithUsage("--shard-weights requires comma-separated positive integers");
			}
			shardWeights = value.split(",").map(Number);
			continue;
		}
		if (argument === "--list") {
			if (list) exitWithUsage("--list may only be specified once");
			list = true;
			continue;
		}
		if (argument === "--plan=json") {
			if (jsonPlan) exitWithUsage("--plan=json may only be specified once");
			jsonPlan = true;
			continue;
		}
		exitWithUsage(`unknown argument: ${argument}`);
	}
	if (list && jsonPlan) exitWithUsage("--list and --plan=json cannot be combined");
	if (nativeRemainder && tier !== "full") {
		exitWithUsage("--native-remainder requires the full tier");
	}
	if (lane === "remainder" && !nativeRemainder)
		exitWithUsage("--lane remainder requires --native-remainder");
	if (shard !== undefined && lane === undefined) exitWithUsage("--shard requires --lane");
	if (
		driverCaseLines !== undefined &&
		(tier !== "full" || lane !== "driver" || shard === undefined)
	) {
		exitWithUsage("--driver-case-lines requires full --lane driver --shard INDEX/COUNT");
	}
	if (shardWeights !== undefined) {
		if (
			shard === undefined ||
			shardWeights.length !== shard.count ||
			!shardWeights.every(Number.isSafeInteger)
		) {
			exitWithUsage("--shard-weights requires one positive integer per shard");
		}
		shard.weights = shardWeights;
	}
	return {
		tier,
		policy,
		list,
		jsonPlan,
		excludeQuality,
		fullOutput,
		nativeRemainder,
		lane,
		shard,
		driverCaseLines,
		test262Baseline,
		workers: workers ?? workerBudget(process.env.MALIGATOR_WORKERS),
		sanitizerWorkers,
	};
}

function shellArgument(value: string): string {
	return /^[\w./:=+-]+$/.test(value) ? value : JSON.stringify(value);
}

function formatCommand(command: Command): string {
	const environment = Object.entries(stageEnvironment(command))
		.map(([name, value]) => `${name}=${shellArgument(value ?? "")}`)
		.join(" ");
	const invocation = [command.command, ...command.args].map(shellArgument).join(" ");
	return environment.length === 0 ? invocation : `${environment} ${invocation}`;
}

function stageWorkers(command: Command): StageWorkers {
	const selectedTestFiles = command.args.filter((argument) =>
		argument.endsWith(".test.ts"),
	).length;
	const pooled =
		selectedTestFiles > 0 ||
		command.kind === "rust" ||
		command.args.includes("scripts/test262.ts");
	const sanitized = command.args.includes("test:sanitize");
	const environment = cleanTestEnvironment(stageOverrides(command));
	const allocation = nestedTestWorkerAllocation(
		workers,
		selectedTestFiles,
		command.kind === "native"
			? plannedNativeTestWorkload(
					sanitized
						? sanitizerTestEnvironment(process.platform, environment)
						: environment,
				)
			: "non-native",
		sanitized ? sanitizerWorkers : undefined,
	);
	const testWorkers = pooled ? allocation.testWorkers : 1;
	return {
		testWorkers,
		childBuildJobs: pooled ? allocation.childBuildJobs : workers,
		sharedBuildJobs: pooled ? allocation.sharedBuildJobs : 0,
		preparationBuildJobs: workers,
	};
}

function stageOverrides(command: Command): NodeJS.ProcessEnv {
	const sanitizerPack = process.env.MALIGATOR_SANITIZER_RUNTIME_PACK;
	return {
		...command.env,
		...(commandLane(command) === "sanitizer" && sanitizerPack !== undefined
			? { MALIGATOR_RUNTIME_PACK: sanitizerPack }
			: {}),
	};
}

function stageEnvironment(command: Command): NodeJS.ProcessEnv {
	const allocation = stageWorkers(command);
	const nestedVitestBuilds = command.args.some((argument) =>
		argument.endsWith(".test.ts"),
	);
	const buildJobs = nestedVitestBuilds
		? allocation.childBuildJobs
		: allocation.preparationBuildJobs;
	return {
		...workerEnvironment(workers),
		MAL_TEST_WORKERS: String(allocation.testWorkers),
		MAL_BUILD_JOBS: String(buildJobs),
		CARGO_BUILD_JOBS: String(buildJobs),
		MAL_SANITIZER_WORKERS: String(allocation.testWorkers),
		MAL_PREPARATION_BUILD_JOBS: String(allocation.preparationBuildJobs),
		...stageOverrides(command),
	};
}

const MAX_STAGE_EXCERPT_BYTES = 4 * 1024;
let remainingExcerptBytes = 16 * 1024;

function showFailureExcerpt(fd: number): void {
	const bytes = fstatSync(fd).size;
	const budget = Math.min(bytes, remainingExcerptBytes, MAX_STAGE_EXCERPT_BYTES);
	if (budget === 0) return;
	remainingExcerptBytes -= budget;

	const excerpt = Buffer.alloc(budget);
	if (bytes <= budget) {
		const length = readSync(fd, excerpt, 0, budget, 0);
		console.error(excerpt.toString("utf8", 0, length));
		return;
	}
	const headBytes = Math.floor(budget / 4);
	const tailBytes = budget - headBytes;
	const headLength = readSync(fd, excerpt, 0, headBytes, 0);
	const tailLength = readSync(fd, excerpt, headBytes, tailBytes, bytes - tailBytes);
	console.error(
		`${excerpt.toString("utf8", 0, headLength)}\n[... ${bytes - budget} bytes omitted ...]\n${excerpt.toString("utf8", headBytes, headBytes + tailLength)}`,
	);
}

function runCommand(
	command: Command,
	progress: CommandProgress,
	current: number,
	total: number,
	telemetryDirectory: string,
): StageReport {
	progress.stage(current, total, command.name);
	rmSync(telemetryDirectory, { recursive: true, force: true });
	mkdirSync(telemetryDirectory, { recursive: true });
	const startedAt = new Date();
	const startedAtMs = performance.now();
	const outputPath = fullOutput
		? null
		: path.join(runDirectory, `stage-${String(current).padStart(2, "0")}.log`);
	const fd = outputPath === null ? undefined : openSync(outputPath, "wx+");
	let result: ReturnType<typeof spawnSync>;
	try {
		result = spawnSync(command.command, command.args, {
			cwd: root,
			env: cleanTestEnvironment({
				...stageEnvironment(command),
				[TEST_TELEMETRY_ENV]: telemetryDirectory,
			}),
			// A shared file keeps stdout and stderr together without a child output buffer.
			stdio: fd === undefined ? "inherit" : ["inherit", fd, fd],
		});
		if (fd !== undefined && result.status !== 0) showFailureExcerpt(fd);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	const report: StageReport = {
		name: command.name,
		invocation: formatCommand(command),
		startedAt: startedAt.toISOString(),
		durationMs: Math.round((performance.now() - startedAtMs) * 1000) / 1000,
		status: result.status,
		signal: result.signal,
		outputPath: outputPath === null ? null : path.relative(root, outputPath),
		telemetry: summarizeTestTelemetry(readTestTelemetry(telemetryDirectory)),
		workers: stageWorkers(command),
	};
	if (result.status === 0) {
		progress.stagePassed(current, total, command.name);
		return report;
	}
	if (result.error?.message) console.error(`[test-suite] ${result.error.message}`);
	else if (result.signal) console.error(`[test-suite] terminated by ${result.signal}`);
	else console.error(`[test-suite] exited with status ${result.status ?? "unknown"}`);
	if (outputPath !== null) console.error(`[test-suite] stage log: ${outputPath}`);
	progress.stageFailed(current, total, command.name);
	return report;
}

const {
	tier,
	policy,
	list,
	jsonPlan,
	excludeQuality,
	fullOutput,
	nativeRemainder,
	lane,
	shard,
	driverCaseLines,
	test262Baseline,
	workers,
	sanitizerWorkers,
} = parseArguments();
const catalog = testSuiteCatalog({ policy, driverCaseLines, test262Baseline });
const { driverCommand } = catalog;
const {
	allSmokeCommands,
	allLaterCommands,
	laneSmokeCommands,
	laneLaterCommands,
	excludedStages,
} = selectTestSuiteCommands(catalog, { tier, lane, nativeRemainder, excludeQuality });

function assertUniqueCommands(commands: Array<Command>): void {
	const names = new Set<string>();
	const invocations = new Set<string>();
	for (const command of commands) {
		if (names.has(command.name)) throw new Error(`duplicate test stage: ${command.name}`);
		names.add(command.name);
		const invocation = formatCommand(command);
		if (invocations.has(invocation)) {
			throw new Error(`duplicate test invocation: ${invocation}`);
		}
		invocations.add(invocation);
	}
}

assertUniqueCommands([...allSmokeCommands, ...allLaterCommands]);
function median(values: Iterable<ShardSeconds>): ShardSeconds {
	const recorded = [...values];
	const middle = (state: keyof ShardSeconds) =>
		recorded.map((seconds) => seconds[state]).sort((left, right) => left - right)[
			Math.floor(recorded.length / 2)
		] ?? 0;
	return { typical: middle("typical"), rebuild: middle("rebuild") };
}

/** Split the selected stages' test files, keeping each file-less stage whole. */
function shardCommands(commands: Array<Command>, request: ShardRequest): Array<Command> {
	const normal = readShardDurations(root, process.platform, lane);
	const sanitized =
		lane === "remainder"
			? readShardDurations(root, process.platform, "sanitizer")
			: normal;
	const hasDriverCases = (command: Command) =>
		command === driverCommand && driverCaseLines !== undefined;
	const items: Array<ShardItem> = commands.flatMap((command, stage) => {
		const durations = commandLane(command) === "sanitizer" ? sanitized : normal;
		const files = testFiles(command);
		const observed = files.flatMap((file) => {
			const duration = durations.files.get(file);
			return duration === undefined ? [] : [duration];
		});
		const fallbackSeconds = median(
			observed.length > 0 ? observed : durations.files.values(),
		);
		if (files.length === 0) {
			if (hasDriverCases(command)) return [];
			return [
				{
					id: `${stage}`,
					seconds: durations.stages.get(command.name) ?? fallbackSeconds,
				},
			];
		}
		return files.map((file) => ({
			id: `${stage}:${file}`,
			seconds: durations.files.get(file) ?? fallbackSeconds,
		}));
	});
	const partitions = partitionShards(items, request.count, request.weights);
	const assigned = partitions.flat();
	if (assigned.length !== items.length || new Set(assigned).size !== items.length)
		throw new Error("shards must assign every stage and test file exactly once");
	assertCompleteSelection(
		"shards",
		items.map(({ id }) => id),
		assigned,
	);
	const selected = new Set(partitions[request.index - 1]);
	return commands.flatMap((command, stage) => {
		const files = testFiles(command);
		const kept = files.filter((file) => selected.has(`${stage}:${file}`));
		const hasAssignedFiles =
			files.length === 0 ? selected.has(`${stage}`) : kept.length > 0;
		if (!hasAssignedFiles && !hasDriverCases(command)) return [];
		const keptFiles = new Set(kept);
		return [
			{
				...command,
				name: `${command.name} · shard ${request.index}/${request.count}`,
				args: command.args.filter(
					(argument) => !argument.endsWith(".test.ts") || keptFiles.has(argument),
				),
				parent: command.name,
			},
		];
	});
}

const shardedCommands =
	shard === undefined
		? undefined
		: shardCommands([...laneSmokeCommands, ...laneLaterCommands], shard);
const laneSmokeNames = new Set(laneSmokeCommands.map((command) => command.name));
const smokeCommands =
	shardedCommands?.filter((command) => laneSmokeNames.has(command.parent!)) ??
	laneSmokeCommands;
const laterCommands =
	shardedCommands?.filter((command) => !laneSmokeNames.has(command.parent!)) ??
	laneLaterCommands;
const scope = {
	coversEntireTier: excludedStages.length === 0 && shard === undefined,
	excludedStages,
};
if (smokeCommands.length + laterCommands.length === 0) {
	exitWithUsage(
		`no ${tier} stages selected${shard === undefined ? "" : ` for shard ${shard.index}/${shard.count}`}`,
	);
}

async function exitAfterPrinting(output: string): Promise<never> {
	await new Promise<void>((resolve, reject) => {
		process.stdout.write(`${output}\n`, (error) => (error ? reject(error) : resolve()));
	});
	process.exit(0);
}

if (list) {
	await exitAfterPrinting(
		[...smokeCommands, ...laterCommands]
			.map((command) => `${command.name}:\n  ${formatCommand(command)}`)
			.join("\n"),
	);
}

if (jsonPlan) {
	const commands = [...smokeCommands, ...laterCommands];
	await exitAfterPrinting(
		JSON.stringify(
			{
				...commandEnvironmentPlan(
					mergeCommandRequirements(commands.map((command) => command.requirements)),
					{
						approval: tier === "full" && !nativeRemainder ? "explicit" : "none",
						workspace: root,
					},
				),
				tier,
				nativeRemainder,
				lane,
				shard: shard ?? null,
				policy,
				scope,
				test262Baseline,
				workers,
				sanitizerWorkers,
				smokeBudget: {
					nominalWorkers: NOMINAL_SMOKE_WORKERS,
					...smokeBudgetForWorkers(workers),
				},
				stages: commands.map((command) => ({
					kind: command.kind,
					...describeTestStage(command),
					parent: command.parent ?? command.name,
					invocation: formatCommand(command),
					requirements: command.requirements,
					workers: stageWorkers(command),
					environment: stageEnvironment(command),
				})),
			},
			null,
			2,
		),
	);
}

const sharedCache = maligatorCacheDirectory();
const suiteReportDirectory = path.join(root, ".cache", "mal-build", "test-suite");
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
const runDirectory = path.join(suiteReportDirectory, "runs", runId);
const telemetryRoot = path.join(runDirectory, "telemetry");
const suiteReportPath = path.join(runDirectory, "report.json");
const latestReportPath = path.join(
	suiteReportDirectory,
	`report-${tier}${nativeRemainder ? "-native-remainder" : ""}${lane === undefined ? "" : `-${lane}`}${shard === undefined ? "" : `-shard-${shard.index}-of-${shard.count}`}.json`,
);
mkdirSync(telemetryRoot, { recursive: true });
const sourceBefore = captureVerificationSource(root);
const environment = captureVerificationEnvironment(root);
let sourceAfter: ReturnType<typeof captureVerificationSource> | null = null;
const suiteStartedAt = new Date();
const suiteStartedAtMs = performance.now();
const stageReports: Array<StageReport> = [];
function persistSuiteReport(complete: boolean): void {
	const contents = `${JSON.stringify(
		{
			schemaVersion: 4,
			runId,
			reportPath: path.relative(root, suiteReportPath),
			tier,
			nativeRemainder,
			lane,
			shard: shard ?? null,
			policy,
			scope,
			test262Baseline,
			workers,
			startedAt: suiteStartedAt.toISOString(),
			durationMs: Math.round((performance.now() - suiteStartedAtMs) * 1000) / 1000,
			complete,
			passed:
				complete &&
				sourceAfter?.digest === sourceBefore.digest &&
				failures === 0 &&
				stageReports.every((stage) => stage.status === 0),
			source: {
				before: sourceBefore,
				after: sourceAfter,
				consistent:
					sourceAfter === null ? null : sourceAfter.digest === sourceBefore.digest,
			},
			environment,
			selection: [...smokeCommands, ...laterCommands].map((command) => ({
				name: command.name,
				invocation: formatCommand(command),
				lane: commandLane(command),
			})),
			stages: stageReports,
		},
		null,
		2,
	)}\n`;
	writeFileSync(suiteReportPath, contents);
	const temporary = path.join(runDirectory, "latest.json");
	writeFileSync(temporary, contents);
	renameSync(temporary, latestReportPath);
}
let failures = 0;
function finish(complete: boolean): void {
	sourceAfter = captureVerificationSource(root);
	if (sourceAfter.digest !== sourceBefore.digest) {
		console.error(
			"[test-suite] source changed during verification; this run cannot establish acceptance",
		);
		failures++;
	}
	persistSuiteReport(complete);
}

async function exitAfterFailure(): Promise<never> {
	await Promise.all(
		[process.stdout, process.stderr].map(
			(stream) =>
				new Promise<void>((resolve) => {
					stream.write("", () => resolve());
				}),
		),
	);
	process.exit(1);
}

persistSuiteReport(false);
console.log(`[test-suite] report: ${suiteReportPath}`);
function smokeState() {
	const smokeIdentity = hashDirectoryTreesCached(
		{
			root,
			directories: [path.join(root, "src"), path.join(root, "runtime")],
			include: (entry) => /\.(?:c|h|rs|ts|mts|json|toml)$/.test(entry.name),
			prefix: [
				process.platform,
				process.arch,
				process.version,
				readFileSync(path.join(root, "package-lock.json"), "utf8"),
				readFileSync(import.meta.filename, "utf8"),
			],
		},
		path.join(
			sharedCache,
			"source-digests",
			`test-suite-${hash("sha256", root, "hex").slice(0, 16)}.json`,
		),
		"test-suite-smoke-v1",
	).digest;
	const smokeStampPath = path.join(sharedCache, "test-suite-smoke.json");
	let previousSmokeIdentity: string | undefined;
	try {
		const stamp = JSON.parse(readFileSync(smokeStampPath, "utf8")) as {
			identity?: unknown;
		};
		if (typeof stamp.identity === "string") previousSmokeIdentity = stamp.identity;
	} catch {
		// A missing or damaged stamp is conservatively cold.
	}
	const coldSmokeRun =
		previousSmokeIdentity !== smokeIdentity ||
		[
			path.join(sharedCache, ARTIFACT_STORE_DIRECTORY, "actions", "runtime-archive"),
			path.join(sharedCache, ARTIFACT_STORE_DIRECTORY, "actions", "rust-library"),
			path.join(TEST262_METADATA.path, ".git"),
			path.join(sharedCache, ARTIFACT_STORE_DIRECTORY, "actions", "test262-input-index"),
		].some((entry) => !existsSync(entry));
	// Cumulative gates must finish when earlier benchmark work evicts an exact artifact
	// while leaving the coarse cache roots that the standalone warm probe can inspect.
	const useColdSmokeBudget = coldSmokeRun || tier !== "smoke";
	const smokeBudget = smokeBudgetForWorkers(workers);
	const fuseMs = useColdSmokeBudget ? smokeBudget.coldMs : smokeBudget.warmMs;
	return {
		identity: smokeIdentity,
		stamp: smokeStampPath,
		fuseMs,
		budget: coldSmokeRun ? "cold" : useColdSmokeBudget ? "completion" : "warm",
	};
}

const smoke = smokeCommands.length === 0 ? undefined : smokeState();
if (smoke?.budget === "cold") {
	console.log(
		`[test-suite] cold caches detected; smoke fuse extended to ${formatCommandDuration(smoke.fuseMs)}`,
	);
} else if (smoke?.budget === "completion") {
	console.log(
		`[test-suite] cumulative gate uses ${formatCommandDuration(smoke.fuseMs)} smoke completion budget`,
	);
}

const smokeStarted = Date.now();
const commands = [...smokeCommands, ...laterCommands];
const progress = new CommandProgress("test-suite");
progress.start(
	`${tier} ${scope.coversEntireTier ? "gate" : "selected stages"} · ${commands.length} stages${smoke === undefined ? "" : ` · ${smoke.budget} smoke budget ${formatCommandDuration(smoke.fuseMs)}`}`,
);
let stageIndex = 0;
if (smoke !== undefined) {
	for (const command of smokeCommands) {
		stageIndex++;
		if (policy === "bail" && Date.now() - smokeStarted >= smoke.fuseMs) {
			console.error("[test-suite] smoke fuse expired before all stages started");
			finish(false);
			await exitAfterFailure();
		}
		const stage = runCommand(
			command,
			progress,
			stageIndex,
			commands.length,
			path.join(telemetryRoot, String(stageIndex).padStart(2, "0")),
		);
		stageReports.push(stage);
		persistSuiteReport(false);
		if (stage.status !== 0) {
			failures++;
			if (policy === "bail") {
				finish(false);
				await exitAfterFailure();
			}
		}
	}

	if (Date.now() - smokeStarted > smoke.fuseMs) {
		console.error(`[test-suite] smoke fuse exceeded ${smoke.fuseMs / 1000}s`);
		failures++;
		if (policy === "bail") {
			finish(false);
			await exitAfterFailure();
		}
	}

	if (failures === 0 && smokeCommands.length === allSmokeCommands.length) {
		mkdirSync(path.dirname(smoke.stamp), { recursive: true });
		writeFileSync(smoke.stamp, `${JSON.stringify({ identity: smoke.identity })}\n`);
	}
}

for (const command of laterCommands) {
	stageIndex++;
	const stage = runCommand(
		command,
		progress,
		stageIndex,
		commands.length,
		path.join(telemetryRoot, String(stageIndex).padStart(2, "0")),
	);
	stageReports.push(stage);
	persistSuiteReport(false);
	if (stage.status !== 0) {
		failures++;
		if (policy === "bail") {
			finish(false);
			await exitAfterFailure();
		}
	}
}

finish(true);
if (failures > 0) {
	console.error(`\n[test-suite] ${failures} stage${failures === 1 ? "" : "s"} failed`);
	await exitAfterFailure();
}
progress.complete(
	`${tier} ${scope.coversEntireTier ? "gate" : "selected stages"} passed`,
);
