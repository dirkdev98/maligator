import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	PerformanceProcessInterruptedError,
	runBoundedProcess,
} from "../performance-process.ts";
import type { Program } from "./generator.ts";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const config = {
	entry: "case.mjs",
	outputName: "case",
	engine: {
		primordials: "locked",
		eval: false,
		realms: false,
		regexp: true,
		temporal: false,
		intl: { enabled: false },
	},
};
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
	output: string;
	runs: number;
	buildMs?: number;
	toolchain?: Array<string>;
}
export interface CaseResult {
	outcomes: Record<Engine, Outcome>;
	verdict: "agreement" | "divergence" | "inconclusive";
	groups: Array<Array<Engine>>;
	signature?: string;
	observation?: string;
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
		/SIG[A-Z0-9]+/.exec(outcome.output)?.[0] ??
		/^exit -?\d+/.exec(outcome.output)?.[0] ??
		"malformed output"
	);
}

export function classify(program: Program, outcomes: CaseResult["outcomes"]): CaseResult {
	const groups: Array<Array<Engine>> = [];
	for (const engine of engines) {
		const outcome = outcomes[engine];
		if (outcome.status !== "success") continue;
		const group = groups.find(([first]) => outcomes[first!].output === outcome.output);
		if (group) group.push(engine);
		else groups.push([engine]);
	}
	const result: CaseResult = { outcomes, groups, verdict: "inconclusive" };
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
				(outcome.status !== "success" || !completeOutput(program, outcome.output))
			);
		})
	)
		return result;
	if (outcomes.node.status !== "success" || outcomes.production.status !== "success")
		return result;
	if (groups.length === 1) return { ...result, verdict: "agreement" };
	if (engines.some((engine) => outcomes[engine].runs !== 2)) return result;
	const lines = engines.map((engine) => outcomes[engine].output.trimEnd().split("\n"));
	const { labels } = program;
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
			observation,
			classes,
			values.map((v) => values.indexOf(v)),
			groups,
		]),
	);
	return { ...result, verdict: "divergence", observation, signature };
}

const observedValue =
	/^(?:undefined:undefined|boolean:(?:true|false)|number:(?:NaN|-?Infinity|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)|bigint:-?\d+|string:(?:TypeError|RangeError|ReferenceError|SyntaxError|EvalError|URIError|Error))$/;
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
				(!label.endsWith(".error") && encodedString.test(value))
			);
		})
	);
}

export async function compare(
	program: Program,
	all: boolean,
	deadline = Infinity,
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
	const invoke = (exe: string, args: Array<string>, ms: number) => {
		const time = Math.min(deadline - Date.now(), ms);
		if (time <= 0) throw new Error("Run budget exhausted");
		return runBoundedProcess(exe, args, { cwd, environment: env, timeoutMs: time });
	};
	const exercise = async (engine: Engine, repeat: boolean) => {
		let stage: Status = engine === "node" ? "execution failure" : "build failure";
		const outcome = outcomes[engine];
		try {
			let exe = process.execPath;
			let args = ["case.mjs"];
			if (engine !== "node") {
				const flags = engine === "development" ? [] : ["--production"];
				if (engine === "interpreted") flags.push("--no-compiled");
				const start = performance.now();
				const built = await invoke(
					process.execPath,
					[join(root, "src/index.ts"), "build", "case.mjs", "--verbose", ...flags],
					180_000,
				);
				outcome.buildMs = Math.round(performance.now() - start);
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
				exe = resolve(cwd, built.stdout.trim());
				args = [];
			}
			stage = "execution failure";
			const execute = async () => {
				const result = await invoke(exe, args, 4_000);
				outcome.runs++;
				if (result.exitCode !== 0) {
					outcome.status = "execution failure";
					outcome.output = `exit ${result.exitCode}: ${result.stderr.slice(-2000)}`;
					return;
				}
				// Only completed, labeled language observations enter the issue workflow.
				if (!completeOutput(program, result.stdout)) {
					outcome.status = "execution failure";
					outcome.output = "Incomplete or unexpected observation stream";
					return;
				}
				if (outcome.runs > 1 && outcome.output !== result.stdout) {
					outcome.status = "unstable";
					outcome.output += `\nSecond execution:\n${result.stdout}`;
					return;
				}
				outcome.status = "success";
				outcome.output = result.stdout;
			};
			await execute();
			if (
				outcome.status === "success" &&
				(repeat || (engine === "production" && outcome.output !== outcomes.node.output))
			)
				await execute();
		} catch (error) {
			if (error instanceof PerformanceProcessInterruptedError) throw error;
			outcome.status =
				error instanceof Error && error.message.startsWith("process terminated by SIG")
					? stage
					: "infrastructure";
			outcome.output = String(error).slice(-2000);
		}
	};
	try {
		writeFileSync(join(cwd, "case.mjs"), program.source);
		writeFileSync(
			join(cwd, "maligator.build.ts"),
			`export default ${JSON.stringify(config)};\n`,
		);
		await exercise("node", true);
		if (outcomes.node.status === "success") {
			await exercise("production", all);
			if (
				all ||
				productFailures.includes(outcomes.production.status) ||
				(outcomes.production.status === "success" &&
					outcomes.production.output !== outcomes.node.output)
			) {
				await exercise("interpreted", true);
				await exercise("development", true);
			}
		}
		return classify(program, outcomes);
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
}
