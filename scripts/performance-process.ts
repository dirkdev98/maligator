import { execFile, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { promisify } from "node:util";

export function stopProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) return;
	if (process.platform === "win32") {
		if (child.exitCode === null && child.signalCode === null) {
			spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
				stdio: "ignore",
			});
		}
		return;
	}
	signalUnixGroup(child.pid, signal);
}

export interface BoundedProcessResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export class PerformanceProcessTimeoutError extends Error {}

export class PerformanceProcessMemoryError extends Error {}

function signalUnixGroup(group: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-group, signal);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A detached group of this process's children can return EPERM on Darwin
		// after all its members have become zombies.
		if (code === "ESRCH" || (code === "EPERM" && process.platform === "darwin"))
			return false;
		throw error;
	}
}

const runMemoryTool = promisify(execFile);
const memorySampleTimeoutMs = 2_000;

async function readMemoryTool(
	command: string,
	args: Array<string>,
	signal: AbortSignal,
): Promise<string> {
	try {
		return (
			await runMemoryTool(command, args, {
				encoding: "utf8",
				signal,
				killSignal: "SIGKILL",
			})
		).stdout;
	} catch (error) {
		if (signal.reason instanceof DOMException && signal.reason.name === "TimeoutError")
			throw new Error(`memory sampling timed out after ${memorySampleTimeoutMs} ms`, {
				cause: error,
			});
		throw error;
	}
}

async function groupPids(group: number, signal: AbortSignal): Promise<Array<string>> {
	const output = await readMemoryTool("pgrep", ["-g", String(group)], signal);
	const pids = output.trim().split(/\s+/);
	if (pids.some((pid) => !/^\d+$/.test(pid)))
		throw new Error("pgrep returned invalid PIDs");
	return pids;
}

/** Darwin's footprint counts compressed pages that resident size leaves out. */
export async function groupFootprintBytes(
	group: number,
	signal = AbortSignal.timeout(memorySampleTimeoutMs),
): Promise<number | undefined> {
	const pids = await groupPids(group, signal);
	let footprint: string;
	let failure: Error | undefined;
	try {
		footprint = await readMemoryTool(
			"footprint",
			["-f", "bytes", ...pids.flatMap((pid) => ["-p", pid])],
			signal,
		);
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!("code" in error) ||
			typeof error.code !== "number" ||
			!("stdout" in error) ||
			typeof error.stdout !== "string"
		) {
			throw error;
		}
		failure = error;
		footprint = error.stdout;
	}
	const bytes = new Map<string, number>(
		[...footprint.matchAll(/^.*\[(\d+)\]: .*Footprint: (\d+) B/gm)].map((match) => [
			match[1]!,
			Number(match[2]),
		]),
	);
	if (failure === undefined && pids.every((pid) => bytes.has(pid))) {
		return pids.reduce((sum, pid) => sum + bytes.get(pid)!, 0);
	}
	// A PID can exit between pgrep and footprint. Every process that
	// survived the measurement still needs its own reading.
	const present = new Set(await groupPids(group, signal));
	const survivors = pids.filter((pid) => present.has(pid));
	if (failure !== undefined && survivors.length === pids.length) throw failure;
	const missing = survivors.find((pid) => !bytes.has(pid));
	if (missing !== undefined)
		throw failure ?? new Error(`footprint omitted process ${missing}`);
	if (survivors.length === 0) return undefined;
	return survivors.reduce((sum, pid) => sum + bytes.get(pid)!, 0);
}

async function groupMemoryBytes(
	group: number,
	signal: AbortSignal,
): Promise<number | undefined> {
	if (process.platform === "darwin") return groupFootprintBytes(group, signal);
	const output = await readMemoryTool("ps", ["-o", "rss=", "-g", String(group)], signal);
	const rows = output.trim().split(/\s+/);
	if (rows.some((row) => !/^\d+$/.test(row))) throw new Error("ps returned invalid RSS");
	return rows.reduce((sum, row) => sum + Number(row) * 1024, 0);
}

export class PerformanceProcessInterruptedError extends Error {
	readonly signal: NodeJS.Signals;

	constructor(signal: NodeJS.Signals) {
		super(`process interrupted by ${signal}`);
		this.signal = signal;
	}
}

/** A timeout owns the complete descendant process group, not only its shell parent. */
export function runBoundedProcess(
	executable: string,
	args: ReadonlyArray<string>,
	options: {
		readonly environment: NodeJS.ProcessEnv;
		readonly timeoutMs: number;
		readonly cwd?: string;
		/** Stops the process group once its memory passes this, looking every second. */
		readonly memoryLimitBytes?: number;
		readonly onStdout?: (chunk: string) => void;
		readonly onStderr?: (chunk: string) => void;
	},
): Promise<BoundedProcessResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(executable, [...args], {
			cwd: options.cwd,
			env: options.environment,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let overLimitBytes: number | undefined;
		let memoryFailure: Error | undefined;
		let interrupted: NodeJS.Signals | undefined;
		let settled = false;
		let forceStop: NodeJS.Timeout | undefined;
		const forceAfterGrace = (signal: NodeJS.Signals) => {
			stopProcessGroup(child, signal);
			forceStop ??= setTimeout(() => stopProcessGroup(child, "SIGKILL"), 2_000);
		};
		const interrupt = (signal: NodeJS.Signals) => {
			interrupted ??= signal;
			forceAfterGrace(signal);
		};
		const onInterrupt = () => interrupt("SIGINT");
		const onTerminate = () => interrupt("SIGTERM");
		process.once("SIGINT", onInterrupt);
		process.once("SIGTERM", onTerminate);
		const { memoryLimitBytes } = options;
		let memoryCheck: NodeJS.Timeout | undefined;
		const cancelSampling = new AbortController();
		const checkMemory = async (group: number, limit: number) => {
			let bytes: number | undefined;
			try {
				bytes = await groupMemoryBytes(
					group,
					AbortSignal.any([
						cancelSampling.signal,
						AbortSignal.timeout(memorySampleTimeoutMs),
					]),
				);
			} catch (error) {
				if (settled || timedOut || interrupted !== undefined) return;
				let failure: unknown = error;
				try {
					if (!signalUnixGroup(group, 0)) return;
				} catch (probeError) {
					failure = new AggregateError([error, probeError]);
				}
				memoryFailure = new Error(
					`could not measure memory for process group ${group}: ${failure instanceof Error ? failure.message : String(failure)}`,
					{ cause: failure },
				);
				stopProcessGroup(child, "SIGKILL");
				return;
			}
			if (settled || timedOut || interrupted !== undefined) return;
			if (bytes !== undefined && bytes > limit) {
				overLimitBytes = bytes;
				stopProcessGroup(child, "SIGKILL");
			} else memoryCheck = setTimeout(() => void checkMemory(group, limit), 1_000);
		};
		if (memoryLimitBytes !== undefined && child.pid !== undefined)
			void checkMemory(child.pid, memoryLimitBytes);
		const cleanup = () => {
			clearTimeout(timeout);
			clearTimeout(memoryCheck);
			cancelSampling.abort();
			if (forceStop !== undefined) clearTimeout(forceStop);
			process.removeListener("SIGINT", onInterrupt);
			process.removeListener("SIGTERM", onTerminate);
		};
		const timeout = setTimeout(() => {
			timedOut = true;
			forceAfterGrace("SIGTERM");
		}, options.timeoutMs);
		timeout.unref();
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
			options.onStdout?.(chunk);
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
			options.onStderr?.(chunk);
		});
		child.once("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			stopProcessGroup(child, "SIGKILL");
			reject(error);
		});
		child.once("close", (code, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			stopProcessGroup(child, "SIGKILL");
			if (timedOut) {
				reject(
					new PerformanceProcessTimeoutError(
						`process timed out after ${options.timeoutMs} ms`,
					),
				);
				return;
			}
			if (overLimitBytes !== undefined) {
				reject(
					new PerformanceProcessMemoryError(
						`process stopped at ${overLimitBytes} bytes of memory, over its limit of ${memoryLimitBytes}`,
					),
				);
				return;
			}
			if (interrupted !== undefined) {
				reject(new PerformanceProcessInterruptedError(interrupted));
				return;
			}
			if (memoryFailure !== undefined) {
				reject(memoryFailure);
				return;
			}
			if (signal !== null) {
				reject(new Error(`process terminated by ${signal}: ${stderr}`));
				return;
			}
			resolve({ stdout, stderr, exitCode: code ?? 1 });
		});
	});
}
