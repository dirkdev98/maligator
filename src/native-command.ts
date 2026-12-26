import { execFileSync, spawn } from "node:child_process";
import {
	closeSync,
	constants,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeBuildContext } from "./native-build-context.ts";
import { buildWorkerCount, workerCount } from "./worker-budget.ts";

const DEFAULT_NATIVE_BUILD_JOBS = 8;
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

interface NativeCommandOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** The batch's own build jobs, when it shares `MAL_BUILD_JOBS` with work beside it. */
	jobs?: number;
}

interface NativeCommand {
	tool: string;
	args: ReadonlyArray<string>;
	cwd?: string;
}

export function nativeBuildJobs(environment: NodeJS.ProcessEnv): number {
	return buildWorkerCount(environment, "MAL_BUILD_JOBS", DEFAULT_NATIVE_BUILD_JOBS);
}

function shellQuote(argument: string): string {
	return `'${argument.replaceAll("'", `'\\''`)}'`;
}

function shellCommand(command: NativeCommand): string {
	const invocation = [command.tool, ...command.args].map(shellQuote).join(" ");
	return command.cwd === undefined
		? invocation
		: `(cd ${shellQuote(command.cwd)} && ${invocation})`;
}

/** A batch of compilers can print hundreds of warnings around the one line that matters. */
function errorsFirst(output: string): string {
	const errors = output.split("\n").filter((line) => /\berror:/.test(line));
	return errors.length === 0 ? output : `${errors.join("\n")}\n\n${output}`;
}

function runCommandWithFileOutput(
	tool: string,
	args: ReadonlyArray<string>,
	options: Pick<NativeCommandOptions, "cwd" | "env"> & { input?: string },
): void {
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
		try {
			execFileSync(tool, [...args], {
				cwd: options.cwd,
				env: options.env,
				stdio: ["pipe", capture(stdoutPath), capture(stderrPath)],
				input: options.input,
			});
		} catch (error) {
			if (error instanceof Error) {
				const stdout = readFileSync(stdoutPath);
				const stderr = readFileSync(stderrPath);
				Object.assign(error, { stdout, stderr, output: [null, stdout, stderr] });
				if (stderr.length > 0) error.message += `\n${errorsFirst(stderr.toString())}`;
			}
			throw error;
		}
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
	options: Pick<NativeCommandOptions, "cwd" | "env">,
): void {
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
		runCommandWithFileOutput("/bin/sh", [], { ...options, input: script });
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
}

/** Run one native tool; only a failure reports its output, so stdout stays the command's own. */
export function runNativeCommand(
	context: NativeBuildContext,
	tool: string,
	args: ReadonlyArray<string>,
	options: NativeCommandOptions = {},
): void {
	context.onCommand?.({ tool, args, cwd: options.cwd });
	runCommandWithFileOutput(tool, args, {
		cwd: options.cwd,
		env: options.env ?? context.environment,
	});
}

/** A native tool that runs while its caller does other synchronous work. */
interface BackgroundNativeCommand {
	/** Whether the tool has exited, so that `wait` returns without blocking. */
	exited(): boolean;
	/** Blocks until the tool exits, then reports it as `runNativeCommand` does. */
	wait(): void;
}

/**
 * Starts one native tool beside the caller's synchronous work. Node reaps children
 * only from its event loop, which that work holds. A status pipe lets `wait` see
 * either the wrapper's exit record or EOF if the wrapper could not deliver it.
 * The wrapper stays in the caller's process group so an interrupt stops the tool
 * with the build.
 */
export function startNativeCommand(
	context: NativeBuildContext,
	tool: string,
	args: ReadonlyArray<string>,
	options: NativeCommandOptions = {},
): BackgroundNativeCommand {
	const command = { tool, args };
	context.onCommand?.({ ...command, cwd: options.cwd });
	const directory = mkdtempSync(path.join(os.tmpdir(), "maligator-background-"));
	const statusPath = path.join(directory, "status");
	const stdoutPath = path.join(directory, "stdout");
	const stderrPath = path.join(directory, "stderr");
	let reader: number | undefined;
	const cleanup = () => {
		if (reader !== undefined) closeSync(reader);
		rmSync(directory, { recursive: true, force: true });
	};
	try {
		execFileSync("mkfifo", ["-m", "600", statusPath]);
		reader = openSync(statusPath, constants.O_RDONLY | constants.O_NONBLOCK);
		const descriptors: Array<number> = [];
		const open = (file: string, flags: string | number) => {
			const fd = openSync(file, flags);
			descriptors.push(fd);
			return fd;
		};
		try {
			const child = spawn(
				"/bin/sh",
				[
					"-c",
					// The tool inherits the writer so EOF waits for it even if the wrapper dies.
					`${shellCommand(command)}
printf '%s\\n' "$?" >&3`,
				],
				{
					cwd: options.cwd,
					env: options.env ?? context.environment,
					stdio: [
						"ignore",
						open(stdoutPath, "w"),
						open(stderrPath, "w"),
						open(statusPath, constants.O_WRONLY | constants.O_NONBLOCK),
					],
				},
			);
			// A failed spawn has no pid and emits an error on the next turn.
			child.on("error", () => {});
			if (child.pid === undefined) throw new Error(`failed to start ${tool}`);
		} finally {
			for (const fd of descriptors) closeSync(fd);
		}
	} catch (error) {
		cleanup();
		throw error;
	}
	const buffer = Buffer.alloc(4);
	let record = "";
	let status: string | undefined;
	const exitStatus = () => {
		if (status !== undefined) return status;
		try {
			const bytes = readSync(reader, buffer);
			record += buffer.toString("utf8", 0, bytes);
			if (/^\d{1,3}\n$/.test(record)) status = record.trimEnd();
			else if (bytes === 0 || record.length >= buffer.length)
				status = "missing exit status";
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
		}
		return status;
	};
	let waited = false;
	return {
		exited: () => waited || exitStatus() !== undefined,
		wait: () => {
			if (waited) throw new Error(`${tool} was already waited for`);
			waited = true;
			try {
				let status = exitStatus();
				while (status === undefined) {
					Atomics.wait(waitBuffer, 0, 0, 20);
					status = exitStatus();
				}
				if (status !== "0")
					throw new Error(
						`${tool} failed (${status}):\n${readFileSync(stdoutPath, "utf8")}\n${readFileSync(stderrPath, "utf8")}`,
					);
			} finally {
				cleanup();
			}
		},
	};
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
	options: NativeCommandOptions = {},
): void {
	if (commands.length === 0) return;
	const environment = options.env ?? context.environment;
	const ownJobs = Math.min(commands.length, options.jobs ?? nativeBuildJobs(environment));
	const sharedSlots = takeSharedBuildSlots(environment, commands.length - ownJobs);
	try {
		runNativeCommandBatch(context, commands, options, ownJobs + sharedSlots.length);
	} finally {
		for (const slot of sharedSlots) rmSync(slot, { force: true });
	}
}

function runNativeCommandBatch(
	context: NativeBuildContext,
	commands: ReadonlyArray<NativeCommand>,
	options: NativeCommandOptions,
	jobs: number,
): void {
	if (jobs === 1) {
		for (const command of commands)
			runNativeCommand(context, command.tool, command.args, {
				...options,
				cwd: command.cwd ?? options.cwd,
			});
		return;
	}

	for (const command of commands) {
		context.onCommand?.({
			tool: command.tool,
			args: command.args,
			cwd: command.cwd ?? options.cwd,
		});
	}
	runParallelShellScript(commands, jobs, {
		cwd: options.cwd,
		env: options.env ?? context.environment,
	});
}
