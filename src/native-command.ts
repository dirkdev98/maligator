import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeBuildContext } from "./native-build-context.ts";
import { buildWorkerCount, workerCount } from "./worker-budget.ts";

const DEFAULT_NATIVE_BUILD_JOBS = 8;

export interface NativeCommandOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	verbose: boolean;
	measureResources?: boolean;
}

export interface NativeCommand {
	tool: string;
	args: ReadonlyArray<string>;
}

export interface NativeCommandMeasurement {
	durationMs: number;
	userCpuMs: number;
	systemCpuMs: number;
	peakRssBytes?: number;
}

export function nativeBuildJobs(environment: NodeJS.ProcessEnv): number {
	return buildWorkerCount(environment, "MAL_BUILD_JOBS", DEFAULT_NATIVE_BUILD_JOBS);
}

function shellQuote(argument: string): string {
	return `'${argument.replaceAll("'", `'\\''`)}'`;
}

function shellCommand(command: NativeCommand): string {
	return [command.tool, ...command.args].map(shellQuote).join(" ");
}

function runCommandWithFileOutput(
	tool: string,
	args: ReadonlyArray<string>,
	options: Pick<NativeCommandOptions, "cwd" | "env"> & {
		input?: string;
		stdout: "capture" | "inherit";
		stderr: "capture" | "inherit";
	},
): Buffer {
	const directory = mkdtempSync(path.join(os.tmpdir(), "maligator-command-output-"));
	const stdoutPath = path.join(directory, "stdout");
	const stderrPath = path.join(directory, "stderr");
	const descriptors: Array<number> = [];
	const capture = (file: string): number => {
		const descriptor = openSync(file, "w");
		descriptors.push(descriptor);
		return descriptor;
	};
	try {
		// Node's pipe limit can kill the compiler or a coordinator with active lanes.
		// Files preserve diagnostics and let every child finish before cleanup.
		const stdout = options.stdout === "capture" ? capture(stdoutPath) : "inherit";
		const stderr = options.stderr === "capture" ? capture(stderrPath) : "inherit";
		try {
			execFileSync(tool, [...args], {
				cwd: options.cwd,
				env: options.env,
				stdio: ["pipe", stdout, stderr],
				input: options.input,
			});
		} catch (error) {
			if (error instanceof Error) {
				const stdout = options.stdout === "capture" ? readFileSync(stdoutPath) : null;
				const stderr = options.stderr === "capture" ? readFileSync(stderrPath) : null;
				Object.assign(error, { stdout, stderr, output: [null, stdout, stderr] });
				if (stderr !== null && stderr.length > 0)
					error.message += `\n${stderr.toString()}`;
			}
			throw error;
		}
		return options.stdout === "capture" ? readFileSync(stdoutPath) : Buffer.alloc(0);
	} finally {
		for (const descriptor of descriptors) closeSync(descriptor);
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * Run the commands in order on `jobs` lanes of one POSIX shell, so each command
 * starts as soon as any lane is free. Lanes claim a command by creating its file
 * under noclobber, which opens it exclusively. The script uses shell builtins only:
 * build environments put nothing but the toolchain on PATH. After a failure no
 * further command starts, and the shell exits with the failing status.
 */
function runParallelShellScript(
	commands: ReadonlyArray<NativeCommand>,
	jobs: number,
	options: Pick<NativeCommandOptions, "cwd" | "env"> & {
		stdout: "capture" | "inherit";
		stderr: "capture" | "inherit";
	},
): Buffer {
	const state = mkdtempSync(path.join(os.tmpdir(), "maligator-commands-"));
	const failed = shellQuote(path.join(state, "failed"));
	const claims = shellQuote(path.join(state, "claim-"));
	const functions = commands.map(
		(command, index) => `mal_command_${index}() {\n${shellCommand(command)}\n}`,
	);
	const script = `${functions.join("\n")}
mal_lane() {
	set -C
	index=0
	while [ "$index" -lt ${commands.length} ]; do
		[ -e ${failed} ] && return
		if { true > ${claims}"$index"; } 2>/dev/null; then
			"mal_command_$index" || { echo "$?" > ${failed}; } 2>/dev/null
		fi
		index=$((index + 1))
	done
}
lane=0
while [ "$lane" -lt ${jobs} ]; do
	mal_lane &
	lane=$((lane + 1))
done
wait
if [ -e ${failed} ]; then
	read -r status < ${failed}
	exit "$status"
fi
`;
	try {
		return runCommandWithFileOutput("/bin/sh", [], { ...options, input: script });
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
}

let timeToolAvailable: boolean | undefined;

/**
 * A build that asked for resource reports requires /usr/bin/time. Commands measured
 * only to schedule later builds run unmeasured without it: minimal Linux images such
 * as Debian's do not install the `time` package.
 */
function measuresResources(
	context: NativeBuildContext,
	options: NativeCommandOptions,
): boolean {
	if (context.measureCommandResources) return true;
	if (options.measureResources !== true) return false;
	if (timeToolAvailable === undefined) {
		try {
			accessSync("/usr/bin/time", constants.X_OK);
			timeToolAvailable = true;
		} catch {
			timeToolAvailable = false;
		}
	}
	return timeToolAvailable;
}

function resourceReportPath(context: NativeBuildContext): string {
	return path.join(
		context.cacheDirectory,
		`.native-resource-${process.pid}-${randomUUID()}.txt`,
	);
}

function timeArguments(reportPath: string, command: NativeCommand): Array<string> {
	return process.platform === "darwin"
		? ["-l", "-o", reportPath, command.tool, ...command.args]
		: ["-v", "-o", reportPath, command.tool, ...command.args];
}

function durationSeconds(value: string): number {
	const parts = value.split(":").map(Number);
	if (parts.some((part) => !Number.isFinite(part))) return Number.NaN;
	if (parts.length === 1) return parts[0]!;
	if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
	if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
	return Number.NaN;
}

function readResourceReport(reportPath: string, tool: string): NativeCommandMeasurement {
	const report = readFileSync(reportPath, "utf8");
	const timing =
		process.platform === "darwin"
			? report.match(
					/(^|\n)\s*([0-9.]+)\s+real\s+([0-9.]+)\s+user\s+([0-9.]+)\s+sys(?:\n|$)/,
				)
			: undefined;
	const elapsedSeconds =
		process.platform === "darwin"
			? Number(timing?.[2])
			: durationSeconds(
					report.match(
						/Elapsed \(wall clock\) time \(h:mm:ss or m:ss\):\s*([^\n]+)/,
					)?.[1] ?? "",
				);
	const userSeconds =
		process.platform === "darwin"
			? Number(timing?.[3])
			: Number(report.match(/User time \(seconds\):\s*([0-9.]+)/)?.[1]);
	const systemSeconds =
		process.platform === "darwin"
			? Number(timing?.[4])
			: Number(report.match(/System time \(seconds\):\s*([0-9.]+)/)?.[1]);
	if (![elapsedSeconds, userSeconds, systemSeconds].every(Number.isFinite)) {
		throw new Error(`native resource measurement omitted timing for ${tool}`);
	}
	const rssMatch =
		process.platform === "darwin"
			? report.match(/(^|\n)\s*([0-9]+)\s+maximum resident set size(?:\n|$)/)
			: report.match(/Maximum resident set size \(kbytes\):\s*([0-9]+)/);
	const rawRss = Number(rssMatch?.[process.platform === "darwin" ? 2 : 1]);
	return {
		durationMs: elapsedSeconds * 1000,
		userCpuMs: userSeconds * 1000,
		systemCpuMs: systemSeconds * 1000,
		...(Number.isSafeInteger(rawRss) && rawRss > 0
			? { peakRssBytes: process.platform === "darwin" ? rawRss : rawRss * 1024 }
			: {}),
	};
}

function reportMeasurement(
	context: NativeBuildContext,
	command: NativeCommand,
	options: NativeCommandOptions,
	measurement: NativeCommandMeasurement,
): void {
	context.onCommandResource?.({
		tool: command.tool,
		args: command.args,
		cwd: options.cwd,
		...measurement,
	});
}

function measuredCommand(
	context: NativeBuildContext,
	command: NativeCommand,
	options: NativeCommandOptions,
): NativeCommandMeasurement {
	const reportPath = resourceReportPath(context);
	let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
	let failure:
		| (Error & { status?: number | null; stdout?: Buffer; stderr?: Buffer })
		| undefined;
	try {
		stdout = runCommandWithFileOutput(
			"/usr/bin/time",
			timeArguments(reportPath, command),
			{
				cwd: options.cwd,
				env: options.env ?? context.environment,
				stdout: "capture",
				stderr: options.verbose ? "inherit" : "capture",
			},
		);
	} catch (error) {
		failure = error as typeof failure;
		stdout = failure?.stdout ?? stdout;
	}
	let measurement: NativeCommandMeasurement;
	try {
		measurement = readResourceReport(reportPath, command.tool);
	} finally {
		rmSync(reportPath, { force: true });
	}
	reportMeasurement(context, command, options, measurement);
	if (failure !== undefined) {
		const stderr = (failure.stderr ?? Buffer.alloc(0)).toString();
		throw new Error(
			`${command.tool} failed (${String(failure.status)}):\n${stdout.toString()}\n${stderr}`,
		);
	}
	if (options.verbose) {
		if (stdout.length > 0) process.stderr.write(stdout);
	}
	return measurement;
}

/** Execute independent commands concurrently through one synchronous coordinator. */
export function runIndependentCommands(
	commands: ReadonlyArray<NativeCommand>,
	options: NativeCommandOptions & { jobs: number },
): void {
	if (commands.length === 0) return;
	const jobs = Math.min(commands.length, options.jobs);
	if (jobs <= 1) {
		for (const command of commands) {
			runCommandWithFileOutput(command.tool, command.args, {
				cwd: options.cwd,
				env: options.env,
				stdout: options.verbose ? "inherit" : "capture",
				stderr: options.verbose ? "inherit" : "capture",
			});
		}
		return;
	}
	runParallelShellScript(commands, jobs, {
		cwd: options.cwd,
		env: options.env,
		stdout: options.verbose ? "inherit" : "capture",
		stderr: options.verbose ? "inherit" : "capture",
	});
}

/** Run one native tool while keeping the CLI's result-only stdout contract. */
export function runNativeCommand(
	context: NativeBuildContext,
	tool: string,
	args: ReadonlyArray<string>,
	options: NativeCommandOptions,
): NativeCommandMeasurement | undefined {
	const command = { tool, args };
	context.onCommand?.({ ...command, cwd: options.cwd });
	if (measuresResources(context, options)) {
		return measuredCommand(context, command, options);
	}
	const stdout = runCommandWithFileOutput(tool, args, {
		cwd: options.cwd,
		env: options.env ?? context.environment,
		stdout: "capture",
		stderr: options.verbose ? "inherit" : "capture",
	});
	if (options.verbose && stdout.length > 0) process.stderr.write(stdout);
	return undefined;
}

/**
 * Takes up to `wanted` free slots of the build pool that the processes of one test run
 * share: `MAL_SHARED_BUILD_JOBS` slot files in the `MAL_SHARED_BUILD_SLOTS` directory.
 * Creating a slot's file exclusively takes it and removing the file returns it. A batch
 * never waits for a slot: it runs with the slots free when it starts and returns them
 * when it ends. A process killed while holding a slot leaves it taken, which only
 * lowers the run's parallelism, since every process keeps its own jobs.
 */
function takeSharedBuildSlots(
	environment: NodeJS.ProcessEnv,
	wanted: number,
): Array<string> {
	const directory = environment.MAL_SHARED_BUILD_SLOTS;
	const configured = environment.MAL_SHARED_BUILD_JOBS;
	if (wanted < 1 || !directory || configured === undefined) return [];
	const taken: Array<string> = [];
	const slots = workerCount(configured, "MAL_SHARED_BUILD_JOBS", 1);
	for (let slot = 0; slot < slots && taken.length < wanted; slot++) {
		const file = path.join(directory, `slot-${slot}`);
		try {
			closeSync(openSync(file, "wx"));
			taken.push(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				for (const held of taken) rmSync(held, { force: true });
				throw error;
			}
		}
	}
	return taken;
}

/** Run independent native commands in bounded POSIX-shell batches. */
export function runNativeCommands(
	context: NativeBuildContext,
	commands: ReadonlyArray<NativeCommand>,
	options: NativeCommandOptions,
): Array<NativeCommandMeasurement | undefined> {
	if (commands.length === 0) return [];
	const environment = options.env ?? context.environment;
	const ownJobs = Math.min(commands.length, nativeBuildJobs(environment));
	const sharedSlots = takeSharedBuildSlots(environment, commands.length - ownJobs);
	try {
		return runNativeCommandBatch(
			context,
			commands,
			options,
			ownJobs + sharedSlots.length,
		);
	} finally {
		for (const slot of sharedSlots) rmSync(slot, { force: true });
	}
}

function runNativeCommandBatch(
	context: NativeBuildContext,
	commands: ReadonlyArray<NativeCommand>,
	options: NativeCommandOptions,
	jobs: number,
): Array<NativeCommandMeasurement | undefined> {
	if (jobs === 1) {
		return commands.map((command) =>
			runNativeCommand(context, command.tool, command.args, options),
		);
	}

	for (const command of commands) {
		context.onCommand?.({ tool: command.tool, args: command.args, cwd: options.cwd });
	}
	if (measuresResources(context, options)) {
		const reportPaths = commands.map(() => resourceReportPath(context));
		try {
			const timedCommands = commands.map((command, index) => ({
				tool: "/usr/bin/time",
				args: timeArguments(reportPaths[index]!, command),
			}));
			const stdout = runParallelShellScript(timedCommands, jobs, {
				cwd: options.cwd,
				env: options.env ?? context.environment,
				stdout: "capture",
				stderr: options.verbose ? "inherit" : "capture",
			});
			if (options.verbose && stdout.length > 0) process.stderr.write(stdout);
			return commands.map((command, index) => {
				const measurement = readResourceReport(reportPaths[index]!, command.tool);
				reportMeasurement(context, command, options, measurement);
				return measurement;
			});
		} finally {
			for (const reportPath of reportPaths) rmSync(reportPath, { force: true });
		}
	}
	const stdout = runParallelShellScript(commands, jobs, {
		cwd: options.cwd,
		env: options.env ?? context.environment,
		stdout: "capture",
		stderr: options.verbose ? "inherit" : "capture",
	});
	if (options.verbose && stdout.length > 0) process.stderr.write(stdout);
	return commands.map(() => undefined);
}
