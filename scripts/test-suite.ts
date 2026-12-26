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
import { cleanTestEnvironment } from "./test-environment.ts";
import { commandLane } from "./test-suite-plan.ts";
import type { Command } from "./test-suite-plan.ts";
import { createTestSuitePlan, smokeBudgetForWorkers } from "./test-suite-planning.ts";
import type { StageWorkers } from "./test-suite-planning.ts";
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

const root = path.resolve(import.meta.dirname, "..");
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

async function exitAfterPrinting(output: string): Promise<never> {
	await new Promise<void>((resolve, reject) => {
		process.stdout.write(`${output}\n`, (error) => (error ? reject(error) : resolve()));
	});
	process.exit(0);
}

const plan = createTestSuitePlan(process.argv.slice(2), process.env, exitWithUsage, root);
const { options, allSmokeCommands, smokeCommands, laterCommands, scope } = plan;
const { formatCommand, stageEnvironment, stageWorkers } = plan;
const {
	tier,
	nativeRemainder,
	lane,
	shard,
	policy,
	test262Baseline,
	workers,
	fullOutput,
} = options;
if (options.list) await exitAfterPrinting(plan.list());
if (options.jsonPlan) await exitAfterPrinting(JSON.stringify(plan.json(), null, 2));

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
				readFileSync(path.join(root, "scripts/test-suite-planning.ts"), "utf8"),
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
