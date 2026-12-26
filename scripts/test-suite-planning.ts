import * as path from "node:path";
import { sanitizerTestEnvironment } from "../src/build-flags.ts";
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

const root = path.resolve(import.meta.dirname, "..");

export interface StageWorkers {
	testWorkers: number;
	childBuildJobs: number;
	sharedBuildJobs: number;
	preparationBuildJobs: number;
}

const NOMINAL_SMOKE_WORKERS = 4;
const WARM_SMOKE_FUSE_MS = 20_000;
// The native smoke fixture needs the host pack, and Test262 can prepare its corpus
// and an eval-enabled pack on the same cold run.
const COLD_SMOKE_FUSE_MS = 900_000;

export function smokeBudgetForWorkers(workers: number): {
	warmMs: number;
	coldMs: number;
} {
	const divisor = Math.min(workers, NOMINAL_SMOKE_WORKERS);
	return {
		warmMs: Math.ceil((WARM_SMOKE_FUSE_MS * NOMINAL_SMOKE_WORKERS) / divisor),
		coldMs: Math.ceil((COLD_SMOKE_FUSE_MS * NOMINAL_SMOKE_WORKERS) / divisor),
	};
}

function parseArguments(
	args: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv,
	invalid: (message?: string) => never,
): {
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
	let fullOutput = environment.GITHUB_ACTIONS === "true";
	let nativeRemainder = false;
	let lane: Lane | undefined;
	let shard: ShardRequest | undefined;
	let driverCaseLines: Array<number> | undefined;
	let test262Baseline: string | undefined;
	let workers: number | undefined;
	let sanitizerWorkers: number | undefined;
	let shardWeights: Array<number> | undefined;
	for (let index = 0; index < args.length; index++) {
		const argument = args[index];
		if (argument === "-h" || argument === "--help") invalid();
		if (argument === "smoke" || argument === "check" || argument === "full") {
			if (tierSeen) invalid("the test tier may only be specified once");
			tier = argument;
			tierSeen = true;
			continue;
		}
		if (argument === "--policy") {
			if (policySeen) invalid("--policy may only be specified once");
			const value = args[++index];
			if (value !== "bail" && value !== "complete") {
				invalid("--policy must be bail or complete");
			}
			policy = value;
			policySeen = true;
			continue;
		}
		if (argument === "--exclude-quality") {
			if (excludeQuality) invalid("--exclude-quality may only be specified once");
			excludeQuality = true;
			continue;
		}
		if (argument === "--full-output") {
			fullOutput = true;
			continue;
		}
		if (argument === "--lane") {
			const value = args[++index];
			if (lane !== undefined || !lanes.includes(value as Lane)) {
				invalid(`--lane requires one of: ${lanes.join(", ")}`);
			}
			lane = value as Lane;
			continue;
		}
		if (argument === "--shard") {
			if (shard !== undefined) invalid("--shard may only be specified once");
			try {
				shard = parseShard(args[++index]);
			} catch (error) {
				invalid(error instanceof Error ? error.message : String(error));
			}
			continue;
		}
		if (argument === "--driver-case-lines") {
			const value = args[++index] ?? "";
			if (driverCaseLines !== undefined || !/^[1-9]\d*(,[1-9]\d*)*$/.test(value)) {
				invalid("--driver-case-lines requires comma-separated positive integers");
			}
			driverCaseLines = value.split(",").map(Number);
			if (
				!driverCaseLines.every(Number.isSafeInteger) ||
				new Set(driverCaseLines).size !== driverCaseLines.length
			) {
				invalid("--driver-case-lines requires unique safe integers");
			}
			continue;
		}
		if (argument === "--native-remainder") {
			if (nativeRemainder) invalid("--native-remainder may only be specified once");
			nativeRemainder = true;
			continue;
		}
		if (argument === "--test262-baseline") {
			const value = args[++index];
			if (test262Baseline !== undefined || value === undefined || value.startsWith("-")) {
				invalid("--test262-baseline requires one file path");
			}
			test262Baseline = path.resolve(value);
			continue;
		}
		if (argument === "--workers") {
			if (workers !== undefined) invalid("--workers may only be specified once");
			const value = args[++index];
			if (value === undefined) invalid("--workers requires a positive integer");
			try {
				workers = workerCount(value, "--workers", 1);
			} catch (error) {
				invalid(error instanceof Error ? error.message : String(error));
			}
			continue;
		}
		if (argument === "--sanitizer-workers") {
			if (sanitizerWorkers !== undefined)
				invalid("--sanitizer-workers may only be specified once");
			const value = args[++index];
			if (value === undefined) invalid("--sanitizer-workers requires a positive integer");
			try {
				sanitizerWorkers = workerCount(value, "--sanitizer-workers", 1);
			} catch (error) {
				invalid(error instanceof Error ? error.message : String(error));
			}
			continue;
		}
		if (argument === "--shard-weights") {
			if (shardWeights !== undefined)
				invalid("--shard-weights may only be specified once");
			const value = args[++index] ?? "";
			if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(value)) {
				invalid("--shard-weights requires comma-separated positive integers");
			}
			shardWeights = value.split(",").map(Number);
			continue;
		}
		if (argument === "--list") {
			if (list) invalid("--list may only be specified once");
			list = true;
			continue;
		}
		if (argument === "--plan=json") {
			if (jsonPlan) invalid("--plan=json may only be specified once");
			jsonPlan = true;
			continue;
		}
		invalid(`unknown argument: ${argument}`);
	}
	if (list && jsonPlan) invalid("--list and --plan=json cannot be combined");
	if (nativeRemainder && tier !== "full") {
		invalid("--native-remainder requires the full tier");
	}
	if (lane === "remainder" && !nativeRemainder)
		invalid("--lane remainder requires --native-remainder");
	if (shard !== undefined && lane === undefined) invalid("--shard requires --lane");
	if (
		driverCaseLines !== undefined &&
		(tier !== "full" || lane !== "driver" || shard === undefined)
	) {
		invalid("--driver-case-lines requires full --lane driver --shard INDEX/COUNT");
	}
	if (shardWeights !== undefined) {
		if (
			shard === undefined ||
			shardWeights.length !== shard.count ||
			!shardWeights.every(Number.isSafeInteger)
		) {
			invalid("--shard-weights requires one positive integer per shard");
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
		workers: workers ?? workerBudget(environment.MALIGATOR_WORKERS),
		sanitizerWorkers,
	};
}

function shellArgument(value: string): string {
	return /^[\w./:=+-]+$/.test(value) ? value : JSON.stringify(value);
}

const budgetAssignments = new RegExp(
	`^(?:(?:${[...Object.keys(workerEnvironment(1)), "MAL_TEST_WORKERS", "MAL_PREPARATION_BUILD_JOBS"].join("|")})=\\d+ )+`,
);

/** The coverage command preserves stage overrides and arguments after the worker budget. */
export function testCoverageInvocation(invocation: string): string {
	return invocation.replace(budgetAssignments, "");
}

function median(values: Iterable<ShardSeconds>): ShardSeconds {
	const recorded = [...values];
	const middle = (state: keyof ShardSeconds) =>
		recorded.map((seconds) => seconds[state]).sort((left, right) => left - right)[
			Math.floor(recorded.length / 2)
		] ?? 0;
	return { typical: middle("typical"), rebuild: middle("rebuild") };
}

/** Resolve the CLI arguments once so execution and both plan formats share a selection. */
export function createTestSuitePlan(
	args: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv = process.env,
	invalid: (message?: string) => never = (message) => {
		throw new Error(message ?? "test suite help requested");
	},
	workspace = root,
) {
	const options = parseArguments(args, environment, invalid);
	const {
		tier,
		policy,
		excludeQuality,
		nativeRemainder,
		lane,
		shard,
		driverCaseLines,
		test262Baseline,
		workers,
		sanitizerWorkers,
	} = options;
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
			if (names.has(command.name))
				throw new Error(`duplicate test stage: ${command.name}`);
			names.add(command.name);
			const invocation = formatCommand(command);
			if (invocations.has(invocation)) {
				throw new Error(`duplicate test invocation: ${invocation}`);
			}
			invocations.add(invocation);
		}
	}

	assertUniqueCommands([...allSmokeCommands, ...allLaterCommands]);
	/** Split the selected stages' test files, keeping each file-less stage whole. */
	function shardCommands(
		commands: Array<Command>,
		request: ShardRequest,
	): Array<Command> {
		const normal = readShardDurations(workspace, process.platform, lane);
		const sanitized =
			lane === "remainder"
				? readShardDurations(workspace, process.platform, "sanitizer")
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
		invalid(
			`no ${tier} stages selected${shard === undefined ? "" : ` for shard ${shard.index}/${shard.count}`}`,
		);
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
		const stageInput = cleanTestEnvironment(stageOverrides(command), environment);
		const allocation = nestedTestWorkerAllocation(
			workers,
			selectedTestFiles,
			command.kind === "native"
				? plannedNativeTestWorkload(
						sanitized
							? sanitizerTestEnvironment(process.platform, stageInput)
							: stageInput,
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
		const sanitizerPack = environment.MALIGATOR_SANITIZER_RUNTIME_PACK;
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

	return {
		options,
		allSmokeCommands,
		smokeCommands,
		laterCommands,
		scope,
		formatCommand,
		stageEnvironment,
		stageWorkers,
		list: () =>
			[...smokeCommands, ...laterCommands]
				.map((command) => `${command.name}:\n  ${formatCommand(command)}`)
				.join("\n"),
		json: () => {
			const commands = [...smokeCommands, ...laterCommands];
			return {
				...commandEnvironmentPlan(
					mergeCommandRequirements(commands.map((command) => command.requirements)),
					{
						approval: tier === "full" && !nativeRemainder ? "explicit" : "none",
						workspace,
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
			};
		},
	};
}
