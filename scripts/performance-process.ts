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

/**
 * Memory of a process group. macOS compresses and swaps out the pages of a process that
 * outgrows the machine, which its resident size leaves out and its footprint counts.
 */
function groupMemoryBytes(group: number): Promise<number> {
	const read = (command: string, args: ReadonlyArray<string>) =>
		new Promise<string>((resolve) => {
			// A process can exit between the listing and its measurement, which fails either tool.
			execFile(command, [...args], (_error, stdout) => resolve(stdout));
		});
	const total = (output: string, pattern: RegExp) =>
		[...output.matchAll(pattern)].reduce((sum, match) => sum + Number(match[1]), 0);
	if (process.platform !== "darwin")
		return read("ps", ["-o", "rss=", "-g", String(group)]).then(
			(output) => total(output, /(\d+)/g) * 1024,
		);
	return read("pgrep", ["-g", String(group)])
		.then((output) => output.split("\n").filter(Boolean))
		.then((pids) =>
			pids.length === 0
				? ""
				: read("footprint", ["-f", "bytes", ...pids.flatMap((pid) => ["-p", pid])]),
		)
		.then((output) => total(output, /^.*\[\d+\]: .*Footprint: (\d+) B/gm));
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
		const checkMemory = async () => {
			const bytes = await groupMemoryBytes(child.pid!);
			if (settled) return;
			if (bytes > memoryLimitBytes!) {
				overLimitBytes = bytes;
				stopProcessGroup(child, "SIGKILL");
			} else memoryCheck = setTimeout(() => void checkMemory(), 1_000);
		};
		if (memoryLimitBytes !== undefined && child.pid !== undefined) void checkMemory();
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
			if (signal !== null) {
				reject(new Error(`process terminated by ${signal}: ${stderr}`));
				return;
			}
			resolve({ stdout, stderr, exitCode: code ?? 1 });
		});
	});
}
