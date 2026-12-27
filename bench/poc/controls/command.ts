import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import * as path from "node:path";
import { repositoryRoot } from "../manifest.ts";

/** One executed command as evidence: what ran, where, how it ended and how long it took. */
export interface CommandRecord {
	readonly label: string;
	readonly argv: ReadonlyArray<string>;
	readonly cwd: string;
	/** Environment entries the control set or cleared on top of the inherited environment. */
	readonly env: Readonly<Record<string, string>>;
	readonly status: number | null;
	readonly signal: string | null;
	readonly error?: string;
	readonly wallMs: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface CommandOptions {
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly timeoutMs?: number;
	/** Runs the command at lower priority so measurements disturb other sessions less. */
	readonly nice?: boolean;
	/** Keeps at most this many characters of each output stream, from the end. */
	readonly keepOutput?: number;
}

const defaultKeep = 64 * 1024;

function tail(text: string, keep: number): string {
	return text.length <= keep
		? text
		: `[${text.length - keep} chars dropped]\n${text.slice(-keep)}`;
}

export function runCommand(
	label: string,
	argv: ReadonlyArray<string>,
	options: CommandOptions = {},
): CommandRecord {
	const [tool, ...args] = options.nice ? ["/usr/bin/nice", "-n", "15", ...argv] : argv;
	if (tool === undefined) throw new Error(`${label}: empty command`);
	const cwd = options.cwd ?? repositoryRoot;
	const spawnOptions: SpawnSyncOptions = {
		cwd,
		env: { ...process.env, ...options.env },
		encoding: "utf8",
		maxBuffer: 512 * 1024 * 1024,
		...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
	};
	const started = performance.now();
	const result = spawnSync(tool, args, spawnOptions);
	const wallMs = performance.now() - started;
	const keep = options.keepOutput ?? defaultKeep;
	return {
		label,
		argv: [tool, ...args],
		cwd: path.relative(repositoryRoot, cwd) || ".",
		env: options.env ?? {},
		status: result.status,
		signal: result.signal,
		...(result.error === undefined ? {} : { error: String(result.error) }),
		wallMs,
		stdout: tail(String(result.stdout ?? ""), keep),
		stderr: tail(String(result.stderr ?? ""), keep),
	};
}

export function median(values: ReadonlyArray<number>): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((left, right) => left - right);
	const middle = sorted.length >> 1;
	return sorted.length % 2 === 1
		? sorted[middle]!
		: (sorted[middle - 1]! + sorted[middle]!) / 2;
}
