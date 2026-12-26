import { execFile, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";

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
	try {
		process.kill(-child.pid, signal);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// Darwin reports EPERM instead of ESRCH for a group whose members are all zombies.
		if (code !== "ESRCH" && !(code === "EPERM" && process.platform === "darwin"))
			throw error;
	}
}

export interface BoundedProcessResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export class PerformanceProcessTimeoutError extends Error {}

export class PerformanceProcessMemoryError extends Error {}

function groupExists(group: number): boolean {
	try {
		process.kill(-group, 0);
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

function readMemoryTool(command: string, args: Array<string>): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(command, args, (error, stdout) => {
			if (error) reject(error);
			else resolve(stdout);
		});
	});
}

/**
 * Memory of a process group. macOS compresses and swaps out the pages of a process that
 * outgrows the machine, which its resident size leaves out and its footprint counts.
 */
async function groupMemoryBytes(group: number): Promise<number> {
	if (process.platform !== "darwin") {
		const output = await readMemoryTool("ps", ["-o", "rss=", "-g", String(group)]);
		const rows = output.trim().split(/\s+/);
		if (rows.some((row) => !/^\d+$/.test(row)))
			throw new Error("ps returned invalid RSS");
		return rows.reduce((sum, row) => sum + Number(row) * 1024, 0);
	}
	const output = await readMemoryTool("pgrep", ["-g", String(group)]);
	const pids = output.trim().split("\n");
	if (pids.some((pid) => !/^\d+$/.test(pid)))
		throw new Error("pgrep returned invalid PIDs");
	const footprint = await readMemoryTool("footprint", [
		"-f",
		"bytes",
		...pids.flatMap((pid) => ["-p", pid]),
	]);
	const rows = [...footprint.matchAll(/^.*\[\d+\]: .*Footprint: (\d+) B/gm)];
	if (rows.length === 0) throw new Error("footprint returned no process measurements");
	return rows.reduce((sum, row) => sum + Number(row[1]), 0);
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
		const checkMemory = async (group: number, limit: number) => {
			let bytes: number;
			try {
				bytes = await groupMemoryBytes(group);
			} catch (error) {
				if (settled || timedOut || interrupted !== undefined) return;
				try {
					if (!groupExists(group)) return;
				} catch (probeError) {
					error = new AggregateError([error, probeError]);
				}
				memoryFailure = new Error(
					`could not measure memory for process group ${group}: ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
				stopProcessGroup(child, "SIGKILL");
				return;
			}
			if (settled || timedOut || interrupted !== undefined) return;
			if (bytes > limit) {
				overLimitBytes = bytes;
				stopProcessGroup(child, "SIGKILL");
			} else memoryCheck = setTimeout(() => void checkMemory(group, limit), 1_000);
		};
		if (memoryLimitBytes !== undefined && child.pid !== undefined)
			void checkMemory(child.pid, memoryLimitBytes);
		const cleanup = () => {
			clearTimeout(timeout);
			clearTimeout(memoryCheck);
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
