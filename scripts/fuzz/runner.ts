import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	PerformanceProcessInterruptedError,
	PerformanceProcessTimeoutError,
	runBoundedProcess,
} from "../performance-process.ts";
import type { Program } from "./generator.ts";
import { confirmationPairs, phases, screens, validIterations } from "./perf.ts";
import type { Measurement, PhaseValues } from "./perf.ts";
import { buildConfig, signatureShape, writeProgram } from "./program.ts";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const engines = ["node", "production", "interpreted", "development"] as const;
type Engine = (typeof engines)[number];
type Status =
	| "success"
	| "unexecuted"
	| "infrastructure"
	| "build failure"
	| "execution failure"
	| "unstable";
interface Outcome {
	status: Status;
	signal?: string;
	output: string;
	runs: number;
	hotOutput?: string;
	screenMs?: PhaseValues;
	buildMs?: number;
	toolchain?: Array<string>;
}
export interface CaseResult {
	config: ReturnType<typeof buildConfig>;
	outcomes: Record<Engine, Outcome>;
	verdict: "agreement" | "divergence" | "inconclusive";
	groups: Array<Array<Engine>>;
	signature?: string;
	observation?: string;
	iterations?: PhaseValues;
	measurement?: Measurement;
}

export function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function executionEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { TZ: "UTC", LC_ALL: "C", NO_COLOR: "1" };
	for (const key of [
		"PATH",
		"HOME",
		"TMPDIR",
		"TMP",
		"TEMP",
		"CC",
		"CXX",
		"AR",
		"SDKROOT",
		"DEVELOPER_DIR",
		"RUSTUP_HOME",
		"CARGO_HOME",
		"RUSTUP_TOOLCHAIN",
		"MALIGATOR_CACHE_DIR",
		"MALIGATOR_WORKERS",
		"CI",
		"SystemRoot",
	]) {
		if (process.env[key] !== undefined) env[key] = process.env[key];
	}
	return env;
}

const productFailures: ReadonlyArray<Status> = [
	"build failure",
	"execution failure",
	"unstable",
];

function failureClass(outcome: Outcome): string {
	if (outcome.status !== "execution failure") return outcome.status;
	return (
		outcome.signal ??
		/SIG[A-Z0-9]+/.exec(outcome.output)?.[0] ??
		/^exit -?\d+/.exec(outcome.output)?.[0] ??
		"malformed output"
	);
}

const externalTerminations = new Set(["SIGKILL", "SIGTERM", "SIGINT", "SIGHUP"]);

function recordProcessError(
	outcome: Outcome,
	error: unknown,
	failure: "build failure" | "execution failure",
) {
	if (
		error instanceof PerformanceProcessInterruptedError ||
		error instanceof FuzzDeadlineError
	)
		throw error;
	outcome.signal =
		error instanceof Error
			? /^process terminated by (SIG[A-Z0-9]+):/.exec(error.message)?.[1]
			: undefined;
	// The OOM killer and runner shutdowns end processes with these signals, so they say
	// nothing about the program; any other signal is a crash the program caused.
	outcome.status =
		outcome.signal === undefined || externalTerminations.has(outcome.signal)
			? "infrastructure"
			: failure;
	outcome.output = String(error).slice(-2000);
}

function sameOutput(a: Outcome, b: Outcome) {
	return a.output === b.output && a.hotOutput === b.hotOutput;
}

export function classify(program: Program, outcomes: CaseResult["outcomes"]): CaseResult {
	const groups: Array<Array<Engine>> = [];
	for (const engine of engines) {
		const outcome = outcomes[engine];
		if (outcome.status !== "success") continue;
		const group = groups.find(([first]) => sameOutput(outcomes[first!], outcome));
		if (group) group.push(engine);
		else groups.push([engine]);
	}
	const result: CaseResult = {
		config: buildConfig(program),
		outcomes,
		groups,
		verdict: "inconclusive",
	};
	const { node, production } = outcomes;
	if (
		node.status === "success" &&
		node.runs === 2 &&
		completeOutput(program, node.output) &&
		productFailures.includes(production.status)
	) {
		// A production build or run that fails where Node completes is a finding by itself;
		// the other configurations' outcomes only classify it.
		const failure = failureClass(production);
		const signature = digest(
			JSON.stringify([
				"failure",
				program.family,
				program.operation,
				...signatureShape(program),
				failure,
				engines.map((engine) => failureClass(outcomes[engine])),
			]),
		);
		return {
			...result,
			verdict: "divergence",
			observation: `production.${failure}`,
			signature,
		};
	}
	if (
		engines.some((engine) => {
			const outcome = outcomes[engine];
			return (
				outcome.status !== "unexecuted" &&
				(outcome.status !== "success" ||
					typeof outcome.hotOutput !== typeof node.hotOutput ||
					!completeOutput(program, outcome.output) ||
					(outcome.hotOutput !== undefined &&
						!completeOutput(program, outcome.hotOutput)))
			);
		})
	)
		return result;
	if (outcomes.node.status !== "success" || outcomes.production.status !== "success")
		return result;
	if (groups.length === 1) return { ...result, verdict: "agreement" };
	if (engines.some((engine) => outcomes[engine].runs !== 2)) return result;
	const lines = engines.map((engine) => {
		const outcome = outcomes[engine];
		return (outcome.output + (outcome.hotOutput ?? "")).trimEnd().split("\n");
	});
	const labels = node.hotOutput
		? [...program.labels, ...program.labels.map((label) => `hot.${label}`)]
		: program.labels;
	const firstProductionDifference = lines[0]!.findIndex(
		(line, i) => line !== lines[1]![i],
	);
	const index =
		firstProductionDifference >= 0
			? firstProductionDifference
			: labels.findIndex((_, i) => lines.some((rows) => rows[i] !== lines[0]![i]));
	if (index < 0) return result;
	const observation = labels[index]!;
	const values = lines.map((rows) => rows[index]!.split("=")[1]!);
	const classes = values.map((value) => {
		if (/^number:(?!-0$)-?\d/.test(value)) return "number:finite";
		if (value.startsWith("utf16:")) return "utf16";
		return value;
	});
	const signature = digest(
		JSON.stringify([
			program.family,
			program.operation,
			...signatureShape(program),
			observation,
			classes,
			values.map((v) => values.indexOf(v)),
			groups,
		]),
	);
	return { ...result, verdict: "divergence", observation, signature };
}

const observedValue =
	/^(?:undefined:undefined|boolean:(?:true|false)|number:(?:NaN|-?Infinity|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)|bigint:-?\d+|string:(?:TypeError|RangeError|ReferenceError|SyntaxError|EvalError|URIError|AggregateError|SuppressedError|Error))$/;
const encodedString = /^utf16:(?:[0-9a-f]{4})*$/;

function completeOutput(program: Program, output: string): boolean {
	const { labels } = program;
	const rows = output.split("\n");
	return (
		rows.length === labels.length + 1 &&
		rows.at(-1) === "" &&
		labels.every((label, index) => {
			const row = rows[index]!;
			const prefix = `${label}=`;
			if (!row.startsWith(prefix)) return false;
			const value = row.slice(prefix.length);
			return (
				observedValue.test(value) ||
				(!label.endsWith(".error") &&
					(value === "object:null" || encodedString.test(value)))
			);
		})
	);
}

function readTiming(program: Program, stderr: string, iterations?: PhaseValues) {
	const rows = stderr.trimEnd().split("\n");
	const counts = { before: 0, after: 0 };
	const ms = { before: 0, after: 0 };
	let hotOutput = "";
	for (const phase of phases) {
		const index = rows.findIndex((line) => line.startsWith(`fuzz-time ${phase} `));
		const frame = /^fuzz-time (before|after) (\d+) (\S+)$/.exec(rows[index] ?? "");
		if (!frame) throw new Error(`Missing phase timing: ${phase}`);
		counts[phase] = Number(frame[2]);
		ms[phase] = Number(frame[3]);
		if (
			!Number.isFinite(ms[phase]) ||
			ms[phase] < 0 ||
			(iterations && counts[phase] !== iterations[phase])
		)
			throw new Error(`Invalid phase timing: ${phase}`);
		const fields = program.labels.filter((label) => label.startsWith(`${phase}.`)).length;
		hotOutput += `${rows.slice(index - fields, index).join("\n")}\n`;
	}
	if (!validIterations(counts) || !completeOutput(program, hotOutput))
		throw new Error("Invalid measured workload");
	return { counts, ms, hotOutput };
}

export function comparisonWorkload(program: Program, iterations?: PhaseValues) {
	const screen = !!program.transitionKind && !program.engine?.eval;
	if (!program.transitionKind || (!screen && !iterations)) return { args: [], screen };
	// Recorded counts can reproduce a correctness finding in the amplified loop.
	const args = iterations
		? ["measure", String(iterations.before), String(iterations.after)]
		: ["calibrate"];
	return { args, screen };
}

export class FuzzDeadlineError extends Error {}

/** The first eval build of a configuration compiles its runtime pack, which no case has time for. */
export async function prepareEvalRuntimes(
	cases: Iterable<{ program: Program; all: boolean }>,
): Promise<void> {
	const prepared = new Set<string>();
	const deadline = Date.now() + 25 * 60_000;
	for (const { program, all } of cases) {
		const engine = buildConfig(program).engine;
		if (!engine.eval) continue;
		for (const mode of all ? ["production", "development"] : ["production"]) {
			const label = `${mode} eval, ${engine.primordials} primordials, Intl ${engine.intl.enabled ? "on" : "off"}`;
			const identity = JSON.stringify([mode, engine]);
			if (prepared.has(identity)) continue;
			const cwd = mkdtempSync(join(tmpdir(), "maligator-fuzz-prepare-"));
			let recentOutput = "";
			try {
				writeProgram(
					{ ...program, files: undefined, source: 'console.log(eval("1"));\n' },
					cwd,
				);
				console.log(`Preparing ${label}`);
				const start = Date.now();
				const remaining = deadline - start;
				if (remaining <= 0) throw new Error("Eval runtime preparation budget exhausted");
				const result = await runBoundedProcess(
					process.execPath,
					[
						join(root, "src/index.ts"),
						"build",
						"case.mjs",
						...(mode === "production" ? ["--production"] : []),
						"--verbose",
					],
					{
						cwd,
						environment: executionEnvironment(),
						timeoutMs: remaining,
						onStderr(chunk) {
							recentOutput = (recentOutput + chunk).slice(-1200);
						},
					},
				);
				if (
					result.exitCode !== 0 ||
					!result.stdout.trim() ||
					result.stderr.includes("native code generation declined")
				)
					throw new Error(`Preparing ${label} failed: ${result.stderr.slice(-4000)}`);
				prepared.add(identity);
				console.log(`Prepared ${label} in ${((Date.now() - start) / 1000).toFixed(1)} s`);
			} catch (error) {
				if (error instanceof PerformanceProcessTimeoutError)
					throw new Error(`Preparing ${label}: ${error.message}\n${recentOutput}`, {
						cause: error,
					});
				throw error;
			} finally {
				rmSync(cwd, { force: true, recursive: true });
			}
		}
	}
}

export async function compare(
	program: Program,
	all: boolean,
	deadline = Infinity,
	options: {
		iterations?: PhaseValues;
		confirm?: "always" | "screen" | "never";
	} = {},
): Promise<CaseResult> {
	const cwd = mkdtempSync(join(tmpdir(), "maligator-fuzz-"));
	const env = executionEnvironment();
	const skipped = (): Outcome => ({ status: "unexecuted", output: "", runs: 0 });
	const outcomes = {
		node: skipped(),
		production: skipped(),
		interpreted: skipped(),
		development: skipped(),
	};
	const invoke = async (
		exe: string,
		args: Array<string>,
		ms: number,
		captureBuildLog = false,
	) => {
		let recentBuildOutput = "";
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new FuzzDeadlineError("Batch deadline reached");
		try {
			return await runBoundedProcess(exe, args, {
				cwd,
				environment: env,
				timeoutMs: Math.min(remaining, ms),
				onStderr: captureBuildLog
					? (chunk) => {
							recentBuildOutput = (recentBuildOutput + chunk).slice(-1200);
						}
					: undefined,
			});
		} catch (error) {
			if (remaining < ms && error instanceof PerformanceProcessTimeoutError)
				throw new FuzzDeadlineError("Batch deadline reached");
			if (error instanceof PerformanceProcessTimeoutError && recentBuildOutput)
				throw new PerformanceProcessTimeoutError(
					`${error.message}\n${recentBuildOutput}`,
				);
			throw error;
		}
	};
	let iterations = options.iterations;
	const executables = new Map<Engine, string>([["node", process.execPath]]);
	const execute = async (
		engine: Engine,
		confirming = false,
	): Promise<PhaseValues | undefined> => {
		const outcome = outcomes[engine];
		const workload = comparisonWorkload(program, iterations);
		const args = engine === "node" ? ["case.mjs"] : [];
		args.push(...workload.args);
		try {
			const result = await invoke(executables.get(engine)!, args, 4_000);
			if (!confirming) outcome.runs++;
			if (result.exitCode !== 0 || !completeOutput(program, result.stdout)) {
				outcome.status = "execution failure";
				outcome.output =
					result.exitCode !== 0
						? `exit ${result.exitCode}: ${result.stderr.slice(-2000)}`
						: "Incomplete or unexpected observation stream";
				return;
			}
			const timing = workload.args.length
				? readTiming(program, result.stderr, iterations)
				: undefined;
			iterations ??= timing?.counts;
			const hotOutput = timing?.hotOutput;
			if (
				outcome.status === "success" &&
				(outcome.output !== result.stdout || outcome.hotOutput !== hotOutput)
			) {
				outcome.status = "unstable";
				outcome.output += `\nRepeated execution:\n${result.stdout}${hotOutput ?? ""}`;
				return;
			}
			outcome.status = "success";
			outcome.output = result.stdout;
			outcome.hotOutput = hotOutput;
			if (workload.screen && !confirming) outcome.screenMs = timing?.ms;
			return workload.screen ? timing?.ms : undefined;
		} catch (error) {
			recordProcessError(outcome, error, "execution failure");
		}
	};
	const exercise = async (engine: Engine, repeat: boolean) => {
		const outcome = outcomes[engine];
		try {
			if (engine !== "node") {
				const command =
					engine === "interpreted"
						? [join(root, "scripts/fuzz/portable-build.ts"), "case.mjs"]
						: [
								join(root, "src/index.ts"),
								"build",
								"case.mjs",
								"--verbose",
								...(engine === "production" ? ["--production"] : []),
							];
				const start = performance.now();
				const built = await invoke(process.execPath, command, 600_000, true).finally(
					() => {
						outcome.buildMs = Math.round(performance.now() - start);
					},
				);
				outcome.toolchain = built.stderr
					.split("\n")
					.map((line) => line.trim())
					.filter((line) => /^(Target|C compiler|Rust compiler): /.test(line));
				if (
					built.exitCode !== 0 ||
					!built.stdout.trim() ||
					built.stderr.includes("native code generation declined")
				) {
					outcome.status =
						built.exitCode === 0 ||
						/toolchain|command not found|No space left|EACCES|EPERM/i.test(
							built.stderr.split("\n").slice(-5).join("\n"),
						)
							? "infrastructure"
							: "build failure";
					outcome.output = built.stderr.slice(-4000);
					return;
				}
				executables.set(engine, resolve(cwd, built.stdout.trim()));
			}
			await execute(engine);
			if (
				outcome.status === "success" &&
				(repeat || (engine === "production" && !sameOutput(outcome, outcomes.node)))
			)
				await execute(engine);
		} catch (error) {
			recordProcessError(outcome, error, "build failure");
		}
	};
	try {
		writeProgram(program, cwd);
		await exercise("node", true);
		let measurement: Measurement | undefined;
		if (outcomes.node.status === "success") {
			await exercise("production", all);
			if (
				iterations &&
				outcomes.node.screenMs &&
				outcomes.production.screenMs &&
				outcomes.production.status === "success" &&
				sameOutput(outcomes.node, outcomes.production)
			) {
				const screen = {
					node: outcomes.node.screenMs,
					production: outcomes.production.screenMs,
				};
				measurement = { iterations, screen, pairs: [] };
				if (
					options.confirm === "always" ||
					(options.confirm !== "never" && phases.some((phase) => screens(screen, phase)))
				) {
					for (let i = 0; i < confirmationPairs; i++) {
						const first = i % 2 === 0 ? "production" : "node";
						const second = first === "node" ? "production" : "node";
						const a = await execute(first, true);
						if (!a) break;
						const b = await execute(second, true);
						if (!b) break;
						measurement.pairs.push(
							first === "node" ? { node: a, production: b } : { node: b, production: a },
						);
					}
				}
			}
			if (
				all ||
				productFailures.includes(outcomes.production.status) ||
				(outcomes.production.status === "success" &&
					!sameOutput(outcomes.production, outcomes.node))
			) {
				await exercise("interpreted", true);
				await exercise("development", true);
			}
		}
		return { ...classify(program, outcomes), iterations, measurement };
	} catch (error) {
		if (!(error instanceof FuzzDeadlineError)) throw error;
		// Finishing the diagnostic engines can cross the deadline after a crash or disagreement.
		if (
			!engines.some(
				(engine) =>
					outcomes[engine].status !== "unexecuted" &&
					outcomes[engine].status !== "success",
			) &&
			!(
				outcomes.production.status === "success" &&
				!sameOutput(outcomes.node, outcomes.production)
			)
		)
			throw error;
		return { ...classify(program, outcomes), iterations };
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
}
