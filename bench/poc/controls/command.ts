import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import * as path from "node:path";
import { repositoryRoot } from "../manifest.ts";

/** One executed command as committed evidence: what ran, where, how it ended and how long it took. */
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

/** The same record with each output stream cut to its last `keep` characters, for committing. */
export function withOutputTails(record: CommandRecord, keep: number): CommandRecord {
	return {
		...record,
		stdout: tail(record.stdout, keep),
		stderr: tail(record.stderr, keep),
	};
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

/** Reads `--name=value` integer flags such as `--repeat=5`. */
export function integerFlag(name: string, fallback: number): number {
	const prefix = `--${name}=`;
	const raw = process.argv.find((argument) => argument.startsWith(prefix));
	if (raw === undefined) return fallback;
	const value = Number(raw.slice(prefix.length));
	if (!Number.isInteger(value) || value < 0)
		throw new Error(`--${name} needs a non-negative integer`);
	return value;
}

/** Reads a comma-separated `--name=a,b` selection, or every choice when absent. */
export function selectionFlag<T extends string>(
	name: string,
	choices: ReadonlyArray<T>,
): ReadonlyArray<T> {
	const prefix = `--${name}=`;
	const raw = process.argv.find((argument) => argument.startsWith(prefix));
	if (raw === undefined) return choices;
	const picked = raw.slice(prefix.length).split(",");
	for (const choice of picked) {
		if (!choices.includes(choice as T)) {
			throw new Error(`--${name}: unknown ${choice}; choose from ${choices.join(", ")}`);
		}
	}
	return picked as Array<T>;
}

export function median(values: ReadonlyArray<number>): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((left, right) => left - right);
	const middle = sorted.length >> 1;
	return sorted.length % 2 === 1
		? sorted[middle]!
		: (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export const scratchRoot = path.join(repositoryRoot, ".cache", "poc", "controls");
