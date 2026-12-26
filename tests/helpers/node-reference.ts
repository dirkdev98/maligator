import { execFileSync } from "node:child_process";
import type { ExecFileSyncOptionsWithStringEncoding } from "node:child_process";

/**
 * Default bound on one Node reference run. A synchronous child blocks the worker's
 * event loop, so Vitest's test and hook timeouts cannot fire while it hangs.
 */
export const NODE_REFERENCE_TIMEOUT_MS = 60_000;

export type NodeReferenceOptions = Pick<
	ExecFileSyncOptionsWithStringEncoding,
	"cwd" | "env" | "input" | "maxBuffer" | "stdio" | "timeout"
>;

/**
 * Runs `node <args>` and returns its stdout as the output a native build must match.
 * A run that exceeds its timeout is killed, and any failure throws an error naming
 * the fixture.
 */
export function nodeReferenceOutput(
	args: ReadonlyArray<string>,
	options: NodeReferenceOptions = {},
): string {
	const timeout = options.timeout ?? NODE_REFERENCE_TIMEOUT_MS;
	try {
		return execFileSync(process.execPath, args, {
			...options,
			encoding: "utf8",
			timeout,
			killSignal: "SIGKILL",
		});
	} catch (error) {
		const failure = error as NodeJS.ErrnoException & {
			stderr?: string;
			status?: number | null;
			signal?: NodeJS.Signals | null;
		};
		const reason =
			failure.code === "ETIMEDOUT"
				? `timed out after ${timeout}ms`
				: failure.status !== undefined && failure.status !== null
					? `exited with status ${failure.status}`
					: failure.signal
						? `was terminated by ${failure.signal}`
						: `could not start (${failure.code ?? "unknown error"})`;
		const command = args.map((arg) =>
			arg.length > 120 ? `${arg.slice(0, 117)}...` : arg,
		);
		const stderr = failure.stderr?.trim();
		throw new Error(
			`Node reference run ${reason}: node ${command.join(" ")}${stderr ? `\n${stderr}` : ""}`,
			{ cause: error },
		);
	}
}

/** Shares successful reference results across product rows in one fixture suite. */
export function createNodeReferenceCache<Result = string>() {
	const results = new Map<string, { value: Result }>();
	return (scenario: string, run: () => Result): Result => {
		const cached = results.get(scenario);
		if (cached !== undefined) return cached.value;
		const value = run();
		results.set(scenario, { value });
		return value;
	};
}
