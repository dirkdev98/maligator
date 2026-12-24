import { spawn } from "node:child_process";
import { get } from "node:http";
import { performance } from "node:perf_hooks";

export interface DevelopmentDriverOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	readinessTimeoutMs?: number;
	requestTimeoutMs?: number;
	shutdownGraceMs?: number;
	shutdownTimeoutMs?: number;
}

export interface DevelopmentDriverExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	forced: boolean;
	shutdownMs: number;
}

export function startDevelopmentDriver(
	executable: string,
	args: ReadonlyArray<string>,
	options: DevelopmentDriverOptions = {},
) {
	const readinessTimeoutMs = options.readinessTimeoutMs ?? 120_000;
	const requestTimeoutMs = options.requestTimeoutMs ?? 250;
	const shutdownGraceMs = options.shutdownGraceMs ?? 1500;
	const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5000;
	for (const duration of [
		readinessTimeoutMs,
		requestTimeoutMs,
		shutdownGraceMs,
		shutdownTimeoutMs,
	]) {
		if (!Number.isFinite(duration) || duration <= 0)
			throw new RangeError("development driver durations must be positive");
	}
	if (shutdownGraceMs >= shutdownTimeoutMs)
		throw new RangeError("shutdown grace must precede shutdown timeout");
	const child = spawn(executable, [...args], {
		cwd: options.cwd,
		env: options.env,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	let failure: Error | undefined;
	let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
	let forced = false;
	let stopping: Promise<DevelopmentDriverExit> | undefined;
	child.stdout.setEncoding("utf-8");
	child.stderr.setEncoding("utf-8");
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.once("error", (error) => {
		failure = error;
	});
	child.once("exit", (code, signal) => {
		exit = { code, signal };
	});
	let closed = false;
	const close = new Promise<void>((resolve) => {
		child.once("close", () => {
			closed = true;
			resolve();
		});
	});
	const output = () => `${stdout}\n${stderr}`;
	const runningError = () => {
		if (failure !== undefined)
			return new Error(
				`development child failed to start: ${failure.message}\n${output()}`,
				{ cause: failure },
			);
		if (exit !== undefined)
			return new Error(
				`development child exited before serving the requested revision (${exit.signal ?? exit.code}):\n${output()}`,
			);
	};
	const kill = (signal: NodeJS.Signals) => {
		if (process.platform === "win32") {
			child.kill(signal);
			return;
		}
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	};
	return {
		get pid() {
			return child.pid;
		},
		get stdout() {
			return stdout;
		},
		get stderr() {
			return stderr;
		},
		get output() {
			return output();
		},
		async waitForRevision(
			revision: number,
			startedAt = performance.now(),
		): Promise<number> {
			const stopped = runningError();
			if (stopped !== undefined) throw stopped;
			const controller = new AbortController();
			let poll: ReturnType<typeof setInterval> | undefined;
			let deadline: ReturnType<typeof setTimeout> | undefined;
			let childStopped: (() => void) | undefined;
			try {
				return await new Promise<number>((resolve, reject) => {
					childStopped = () => reject(runningError()!);
					child.once("error", childStopped);
					child.once("exit", childStopped);
					deadline = setTimeout(
						() => {
							reject(
								new Error(
									`timed out waiting for served revision ${revision}:\n${output()}`,
								),
							);
						},
						readinessTimeoutMs - (performance.now() - startedAt),
					);

					const probe = () => {
						const port = [...stdout.matchAll(/DX_HTTP_PORT (\d+)\r?\n/g)].at(-1)?.[1];
						if (port === undefined) return;
						const signal = AbortSignal.any([
							controller.signal,
							AbortSignal.timeout(Math.min(Math.ceil(requestTimeoutMs), 2 ** 31 - 1)),
						]);
						// A rebuild can close active connections while other probes are in flight.
						const ignoreDisconnect = () => {};
						get(`http://127.0.0.1:${port}`, { signal }, (response) => {
							let body = "";
							response.setEncoding("utf8").on("data", (chunk: string) => {
								body += chunk;
							});
							response.on("error", ignoreDisconnect);
							response.on("end", () => {
								if (
									response.statusCode !== undefined &&
									response.statusCode >= 200 &&
									response.statusCode < 300 &&
									body === String(revision)
								)
									resolve(performance.now() - startedAt);
							});
						}).on("error", ignoreDisconnect);
					};
					probe();
					poll = setInterval(probe, 5);
				});
			} finally {
				clearInterval(poll);
				clearTimeout(deadline);
				controller.abort();
				if (childStopped !== undefined) {
					child.off("error", childStopped);
					child.off("exit", childStopped);
				}
			}
		},
		/** Ends the child with `signal`, sent to its process group or, as `alone`, only to it. */
		stop({
			signal = "SIGTERM",
			alone = false,
		}: {
			signal?: NodeJS.Signals;
			alone?: boolean;
		} = {}): Promise<DevelopmentDriverExit> {
			return (stopping ??= (async () => {
				const startedAt = performance.now();
				if (!closed) {
					let force: ReturnType<typeof setTimeout> | undefined;
					let timeout: ReturnType<typeof setTimeout> | undefined;
					try {
						if (alone) child.kill(signal);
						else kill(signal);
						const expired = new Promise<never>((_resolve, reject) => {
							force = setTimeout(() => {
								forced = true;
								try {
									kill("SIGKILL");
								} catch (error) {
									reject(error instanceof Error ? error : new Error(String(error)));
								}
							}, shutdownGraceMs);
							timeout = setTimeout(() => {
								reject(
									new Error(
										`development child did not close after SIGKILL:\n${output()}`,
									),
								);
							}, shutdownTimeoutMs);
						});
						await Promise.race([close, expired]);
					} finally {
						clearTimeout(force);
						clearTimeout(timeout);
					}
				}
				return {
					code: child.exitCode,
					signal: child.signalCode,
					stdout,
					stderr,
					forced,
					shutdownMs: performance.now() - startedAt,
				};
			})());
		},
	};
}
