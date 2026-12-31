import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isCompileError } from "../../../src/compiler/diagnostics.ts";
import { build, BuildSession } from "../../../src/driver/build.ts";
import type { BuildOptions } from "../../../src/driver/build.ts";
import { readPackManifest } from "../../../src/driver/pack.ts";
import { Trace } from "../../../src/driver/trace.ts";
import { runnerForImage } from "../../../src/runtime-pack/runner.ts";
import type { PreparedRunner } from "../../../src/runtime-pack/runner.ts";

/**
 * Builds one program per allocation mode in-process through the driver and runs
 * each product next to Node. `portable` is an image the prepared runner evaluates
 * without machine code; the other modes are native executables, of which the narrow
 * ones need an arm64 pack.
 */
export const MODES = [
	"linear-scan",
	"spill-only",
	"narrow",
	"narrow-spill-only",
	"portable",
] as const;
export type Mode = (typeof MODES)[number];

/** The modes that build with `pack`. */
export function modesOf(pack: string): ReadonlyArray<Mode> {
	return readPackManifest(pack).target === "x86_64-unknown-linux-gnu"
		? MODES.filter((mode) => mode !== "narrow" && mode !== "narrow-spill-only")
		: MODES;
}

export interface Outcome {
	readonly stdout: string;
	readonly status: number | null;
	readonly signal: string | null;
}

export interface Run {
	readonly input: string;
	readonly gcStress: boolean;
	readonly node: Outcome;
	readonly modes: Partial<Record<Mode, Outcome>>;
}

export interface Verdict {
	/** Modes whose build failed, with the first line of the failure. */
	readonly builds: Partial<Record<Mode, string>>;
	readonly runs: ReadonlyArray<Run>;
	/**
	 * What failed, one entry per mode, sorted: `<mode>:build:<error>` for a failed
	 * build, its error without numbers, and `<mode>:run` for a run that disagreed
	 * with Node. Empty when everything agreed; equal signatures are the same failure
	 * for the reducer.
	 */
	readonly signature: ReadonlyArray<string>;
	/** Node failed the program itself, so no product was built. */
	readonly invalid: boolean;
}

export interface DifferentialOptions {
	readonly pack: string;
	readonly runner: PreparedRunner;
	/** Scratch directory for sources and products; created, and removed by `close`. */
	readonly directory: string;
	/** The modes to build; every one the pack builds when unset. */
	readonly modes?: ReadonlyArray<Mode>;
	/** `MAL_GC_STRESS` for one extra compiled run of the first input; 0 skips it. */
	readonly gcStress?: number;
	readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
/**
 * A stressed run collects at every safepoint, and compiled code reaches one at every
 * allocation and call, so it does far more work than an ordinary run of the input.
 */
const STRESS_TIMEOUT_FACTOR = 6;

function execute(
	command: string,
	args: ReadonlyArray<string>,
	timeoutMs: number,
	env?: NodeJS.ProcessEnv,
): Promise<Outcome> {
	return new Promise((resolve) => {
		execFile(
			command,
			args,
			{
				encoding: "utf8",
				timeout: timeoutMs,
				maxBuffer: 16 * 2 ** 20,
				...(env && { env }),
			},
			(error, stdout) => {
				const failure = error as
					| (Error & { code?: unknown; signal?: string | null })
					| null;
				resolve({
					stdout,
					status:
						failure === null ? 0 : typeof failure.code === "number" ? failure.code : null,
					signal: failure?.signal ?? null,
				});
			},
		);
	});
}

/**
 * The error a failed build reports, without the job that ran it, source positions,
 * value numbers or function names, which change when a reducer edits the program.
 */
function errorKind(message: string): string {
	const line =
		message
			.split("\n")
			.find((text) => /^\w*Error: /.test(text) && !/^Error: job \d+ /.test(text)) ??
		message.split("\n")[0]!;
	return line.replaceAll(/\d+/g, "#");
}

function sameOutcome(left: Outcome, right: Outcome): boolean {
	return (
		left.stdout === right.stdout &&
		left.status === right.status &&
		left.signal === right.signal
	);
}

export class Differential {
	readonly #options: DifferentialOptions;
	readonly #modes: ReadonlyArray<Mode>;
	readonly #session = new BuildSession();
	#programs = 0;

	constructor(options: DifferentialOptions) {
		this.#options = options;
		this.#modes = options.modes ?? modesOf(options.pack);
		mkdirSync(options.directory, { recursive: true });
	}

	/** Builds `source` in every mode and runs each product once per input. */
	async check(source: string, inputs: ReadonlyArray<string>): Promise<Verdict> {
		const { pack, runner, directory, gcStress = 1 } = this.#options;
		const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const work = path.join(directory, `program-${this.#programs++}`);
		mkdirSync(work, { recursive: true });
		const entry = path.join(work, "main.js");
		writeFileSync(path.join(work, "package.json"), '{ "type": "module" }\n');
		writeFileSync(entry, source);
		try {
			const nodeRuns = await Promise.all(
				inputs.map((input) => execute(process.execPath, [entry, input], timeoutMs)),
			);
			if (nodeRuns.some((run) => run.status !== 0 || run.signal !== null))
				return { builds: {}, runs: [], signature: [], invalid: true };

			const builds: Partial<Record<Mode, string>> = {};
			const products: Partial<Record<Mode, string>> = {};
			for (const mode of this.#modes) {
				const output = path.join(work, mode === "portable" ? "app.image" : mode);
				const options: BuildOptions = {
					entry,
					output,
					store: path.join(directory, "store"),
					// The coordinator compiles alone, so a sweep stays on one core per process.
					schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
					persistence: "off",
					...(mode === "portable"
						? { product: "portable" as const }
						: {
								product: "native" as const,
								pack,
								allocation: mode,
							}),
				};
				try {
					await build(options, new Trace(), this.#session);
					products[mode] = output;
				} catch (error) {
					builds[mode] = isCompileError(error)
						? `CompileError: ${error.diagnostics.map((entry) => `${entry.line}:${entry.column} ${entry.message}`).join("; ")}`
						: String(error instanceof Error ? (error.stack ?? error.message) : error)
								.split("\n")
								.slice(0, 6)
								.join("\n");
				}
			}

			const plans = inputs.map((input, index) => ({
				input,
				gcStress: false,
				node: nodeRuns[index]!,
			}));
			if (gcStress > 0 && inputs.length > 0)
				plans.push({ input: inputs[0]!, gcStress: true, node: nodeRuns[0]! });
			const runs = await Promise.all(
				plans.map(async ({ input, gcStress: stressed, node }): Promise<Run> => {
					const env = stressed
						? { ...process.env, MAL_GC_STRESS: String(gcStress), MAL_GC_VERIFY: "1" }
						: undefined;
					const limit = stressed ? timeoutMs * STRESS_TIMEOUT_FACTOR : timeoutMs;
					const outcomes = await Promise.all(
						this.#modes.map(async (mode) => {
							const product = products[mode];
							if (product === undefined) return [mode, undefined] as const;
							const outcome =
								mode === "portable"
									? await execute(
											runnerForImage(runner, readFileSync(product)),
											[product, input],
											limit,
											env,
										)
									: await execute(product, [input], limit, env);
							return [mode, outcome] as const;
						}),
					);
					const modes: Partial<Record<Mode, Outcome>> = {};
					for (const [mode, outcome] of outcomes) if (outcome) modes[mode] = outcome;
					return { input, gcStress: stressed, node, modes };
				}),
			);
			const failed = new Set<string>();
			for (const [mode, message] of Object.entries(builds))
				failed.add(`${mode}:build:${errorKind(message)}`);
			for (const run of runs)
				for (const [mode, outcome] of Object.entries(run.modes))
					if (!sameOutcome(outcome, run.node)) failed.add(`${mode}:run`);
			return { builds, runs, signature: [...failed].sort(), invalid: false };
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}

	async close(): Promise<void> {
		await this.#session.close();
	}
}
