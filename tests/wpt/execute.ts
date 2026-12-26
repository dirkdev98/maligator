import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { HOST_MAIN } from "../../src/test-harness.ts";
import type {
	BuildOptions,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";
import { scheduleTestJobs } from "../../src/testing/scheduler.ts";
import { buildWorkerCount, nestedTestWorkerAllocation } from "../../src/worker-budget.ts";
import {
	classifyWptResults,
	createWptExecutionEnvironment,
	createWptProgram,
	parseWptOutput,
	shouldAbortWptRun,
} from "./harness.ts";
import type {
	WptBackend,
	WptClassification,
	WptExecutionKey,
	WptExpectation,
	WptHarnessResult,
	WptManifestEntry,
	WptMode,
	WptPinnedTest,
	WptPolicy,
	WptSubtestResult,
} from "./harness.ts";
import { withWptServer } from "./server.ts";

const PROCESS_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;

export interface WptProcessResult {
	exitStatus: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	error: string | null;
	stdout: string;
	stderr: string;
}

export interface WptExecutionReport extends WptExecutionKey {
	target: "server-main";
	harness: WptHarnessResult;
	process: WptProcessResult;
	terminalStatus?: "TIMEOUT" | "CRASH";
	results: Array<WptSubtestResult>;
	verdicts: Array<WptClassification>;
	missingExpectations: Array<WptExpectation>;
}

type WptInvocation = ReturnType<typeof resolveHarnessExecutionInvocation>;

/** Builds one variant off the runner thread so other programs can build and run. */
export async function buildWptTest(
	entry: WptManifestEntry,
	pinned: WptPinnedTest,
	options: {
		variant: string;
		backend: WptBackend;
		directory: string;
		subtestTimeoutMs?: number;
		environment?: NodeJS.ProcessEnv;
	},
): Promise<WptInvocation> {
	mkdirSync(options.directory, { recursive: true });
	const fixture = path.join(options.directory, "test.js");
	writeFileSync(
		fixture,
		createWptProgram(entry, pinned, options.variant, options.subtestTimeoutMs),
	);
	const build: BuildOptions = {
		fixture,
		name: `wpt-${options.backend}`,
		mainFile: HOST_MAIN,
		outDir: options.directory,
		compiled: options.backend === "compiled",
	};
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL("./build-worker.ts", import.meta.url), {
			workerData: build,
			env: options.environment,
		});
		let invocation: WptInvocation | undefined;
		worker.once("message", (result: WptInvocation) => {
			invocation = result;
		});
		worker.once("error", reject);
		worker.once("exit", (code) => {
			if (code === 0 && invocation !== undefined) resolve(invocation);
			else reject(new Error(`WPT build worker exited with status ${code}`));
		});
	});
}

function executeBinary(
	{ executable, args }: WptInvocation,
	env: NodeJS.ProcessEnv,
	timeout: number,
): Promise<WptProcessResult> {
	return new Promise((resolve) => {
		execFile(
			executable,
			args,
			{ env, encoding: "utf8", timeout, maxBuffer: OUTPUT_LIMIT_BYTES },
			(error, stdout, stderr) => {
				resolve({
					exitStatus:
						error === null ? 0 : typeof error.code === "number" ? error.code : null,
					signal: error?.signal ?? null,
					timedOut: error?.killed === true && error.code === null,
					error: typeof error?.code === "string" ? error.message : null,
					stdout,
					stderr,
				});
			},
		);
	});
}

function harnessError(path: string, message: string): WptHarnessResult {
	return { path, status: "ERROR", total: 0, message };
}

function failedWptBuild(
	execution: WptExecutionKey,
	error: unknown,
	expectations: Array<WptExpectation>,
): WptExecutionReport {
	const message = error instanceof Error ? error.message : String(error);
	return {
		...execution,
		target: "server-main",
		harness: harnessError(execution.path, `build failed: ${message}`),
		process: {
			exitStatus: null,
			signal: null,
			timedOut: false,
			error: message,
			stdout: "",
			stderr: "",
		},
		results: [],
		verdicts: [],
		missingExpectations: expectations,
	};
}

/** Runs a built variant in one mode and judges its subtests. */
export async function runWptTest(
	binary: WptInvocation,
	entry: WptManifestEntry,
	pinned: WptPinnedTest,
	execution: WptExecutionKey,
	options: {
		environment: NodeJS.ProcessEnv;
		expectations: Array<WptExpectation>;
		processTimeoutMs?: number;
	},
): Promise<WptExecutionReport> {
	const env = createWptExecutionEnvironment(options.environment, execution.mode);
	const timeout = options.processTimeoutMs ?? PROCESS_TIMEOUT_MS;
	const { result: child, missingHandlers } = entry.server
		? await withWptServer(entry, pinned, (origin) =>
				executeBinary(binary, { ...env, MAL_WPT_ORIGIN: origin }, timeout),
			)
		: { result: await executeBinary(binary, env, timeout), missingHandlers: [] };
	const terminalStatus = child.timedOut
		? "TIMEOUT"
		: child.exitStatus === 0
			? undefined
			: "CRASH";
	let parsed: ReturnType<typeof parseWptOutput>;
	try {
		parsed = parseWptOutput(child.stdout, execution, terminalStatus);
	} catch (error) {
		parsed = {
			subtests: [],
			harness: harnessError(
				entry.path,
				`malformed harness transport: ${error instanceof Error ? error.message : String(error)}`,
			),
		};
	}
	if (missingHandlers.length > 0) {
		parsed.harness.status = "ERROR";
		parsed.harness.message = `unimplemented WPT fixture handlers: ${missingHandlers.join(", ")}`;
	}
	const classified = classifyWptResults(parsed.subtests, options.expectations);
	return {
		...execution,
		target: "server-main",
		harness: parsed.harness,
		process: child,
		...(terminalStatus === undefined ? {} : { terminalStatus }),
		results: parsed.subtests,
		verdicts: classified.results,
		missingExpectations: classified.missing,
	};
}

export interface WptProgram {
	entry: WptManifestEntry;
	pinned: WptPinnedTest;
	variant: string;
	backend: WptBackend;
	modes: Array<WptMode>;
}

/** Runs prepared programs in parallel and returns the report in selection order. */
export async function runWptSelection(
	programs: ReadonlyArray<WptProgram>,
	options: {
		buildRoot: string;
		keepArtifacts?: boolean;
		workers: number;
		policy: WptPolicy;
		environment: NodeJS.ProcessEnv;
		expectationsFor: (execution: WptExecutionKey) => Array<WptExpectation>;
		onBuild?: (program: WptProgram) => void;
		onExecution?: (report: WptExecutionReport) => void;
	},
): Promise<{ executions: Array<WptExecutionReport>; aborted: boolean }> {
	const { environment, policy } = options;
	// Pack preparation runs ahead of the selection. Each slot can build its own program.
	const { testWorkers, childBuildJobs } = nestedTestWorkerAllocation(
		options.workers,
		programs.length,
		"prepared-native",
	);
	const buildEnvironment: NodeJS.ProcessEnv = {
		...environment,
		MALIGATOR_WORKERS: String(childBuildJobs),
		MAL_BUILD_JOBS: String(
			Math.min(
				childBuildJobs,
				buildWorkerCount(environment, "MAL_BUILD_JOBS", childBuildJobs),
			),
		),
		CARGO_BUILD_JOBS: String(
			Math.min(
				childBuildJobs,
				buildWorkerCount(environment, "CARGO_BUILD_JOBS", childBuildJobs),
			),
		),
	};
	delete buildEnvironment.MAL_SHARED_BUILD_JOBS;
	delete buildEnvironment.MAL_SHARED_BUILD_SLOTS;

	let aborted = false;
	const reports = await scheduleTestJobs(
		programs,
		testWorkers,
		async (program, index) => {
			const { entry, pinned, variant, backend, modes } = program;
			const directory = path.join(options.buildRoot, String(index));
			try {
				options.onBuild?.(program);
				let binary: WptInvocation | undefined;
				let buildError: unknown;
				try {
					binary = await buildWptTest(entry, pinned, {
						variant,
						backend,
						directory,
						environment: buildEnvironment,
					});
				} catch (error) {
					buildError = error;
				}
				const executions: Array<WptExecutionReport> = [];
				for (const mode of modes) {
					const execution: WptExecutionKey = { path: entry.path, variant, backend, mode };
					const expectations = options.expectationsFor(execution);
					const report =
						binary === undefined
							? failedWptBuild(execution, buildError, expectations)
							: await runWptTest(binary, entry, pinned, execution, {
									environment,
									expectations,
								});
					const abort = shouldAbortWptRun(policy, report);
					aborted ||= abort;
					executions.push(report);
					options.onExecution?.(report);
					if (abort) break;
				}
				return executions;
			} finally {
				if (!options.keepArtifacts) rmSync(directory, { recursive: true, force: true });
			}
		},
		() => !aborted,
	);
	const executions = [...reports.values()].flat();
	// In-flight programs can finish after bail. The report still ends where a serial run would stop.
	const end = executions.findIndex((report) => shouldAbortWptRun(policy, report));
	return { executions: aborted ? executions.slice(0, end + 1) : executions, aborted };
}
