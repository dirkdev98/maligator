import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import * as path from "node:path";

export const timeTool = "/usr/bin/time";

export class CommandExitError extends Error {}
export class OutputMismatchError extends Error {}

export interface Resources {
	instructions: number;
	peakMemoryBytes: number;
	wallMs: number;
}

function counter(report: string, label: string): number {
	const value = Number(
		report.match(new RegExp(`^\\s*(\\d+)\\s+${label}\\s*$`, "m"))?.[1],
	);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`macOS time -l omitted a positive ${label} counter`);
	}
	return value;
}

export function retiredInstructions(report: string): number {
	return counter(report, "instructions retired");
}

export function readResources(file: string, wallMs: number): Resources {
	const report = readFileSync(file, "utf8");
	return {
		instructions: retiredInstructions(report),
		peakMemoryBytes: counter(report, "peak memory footprint"),
		wallMs,
	};
}

export function command(executable: string, args: Array<string>, cwd?: string): string {
	const result = spawnSync(executable, args, {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0)
		throw new Error(`${executable} ${args.join(" ")}: ${result.stderr.trim()}`);
	return result.stdout.trim();
}

export function done(
	child: ReturnType<typeof spawn>,
	abort: AbortSignal,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	return new Promise((resolve, reject) => {
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const stop = () => {
			const pid = child.pid;
			if (pid === undefined) return;
			const signal = (name: NodeJS.Signals) => {
				try {
					process.kill(-pid, name);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH")
						reject(new Error(`Could not stop process group ${pid}`, { cause: error }));
				}
			};
			signal("SIGTERM");
			killTimer = setTimeout(() => signal("SIGKILL"), 5000);
		};
		const cleanup = () => {
			clearTimeout(killTimer);
			abort.removeEventListener("abort", stop);
		};
		abort.addEventListener("abort", stop, { once: true });
		child.once("error", (error) => {
			cleanup();
			reject(error);
		});
		child.once("close", (code, signal) => {
			cleanup();
			resolve({ code, signal });
		});
	});
}

export async function run(
	executable: string,
	args: Array<string>,
	cwd: string,
	env: NodeJS.ProcessEnv,
	logs: string,
	label: string,
	abort: AbortSignal,
	timed = true,
): Promise<{ stdout: string; stderr: string; resources?: Resources }> {
	const lifetime = AbortSignal.any([abort, AbortSignal.timeout(20 * 60_000)]);
	lifetime.throwIfAborted();
	const stdout = path.join(logs, `${label}.out`);
	const stderr = path.join(logs, `${label}.err`);
	const time = path.join(logs, `${label}.time`);
	const out = openSync(stdout, "w");
	try {
		const err = openSync(stderr, "w");
		try {
			const start = performance.now();
			const child = spawn(
				"/usr/bin/nice",
				["-n", "15", ...(timed ? [timeTool, "-l", "-o", time] : []), executable, ...args],
				{ cwd, env, stdio: ["ignore", out, err], detached: true },
			);
			const result = await done(child, lifetime);
			lifetime.throwIfAborted();
			if (result.code !== 0)
				throw new CommandExitError(
					`${label} exited ${result.code ?? result.signal}. See ${stderr}`,
				);
			return {
				stdout,
				stderr,
				resources: timed ? readResources(time, performance.now() - start) : undefined,
			};
		} finally {
			closeSync(err);
		}
	} finally {
		closeSync(out);
	}
}
