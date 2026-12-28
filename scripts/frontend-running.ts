import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { lowerModuleDeclarations } from "../src/compiler/source.ts";
import { Unsupported } from "../tests/compiler/ssa-evaluation.ts";
import { readSyntaxFor } from "./frontend-differential.ts";
import { traceInEngine, traceOfRecords } from "./fuzz/running.ts";
import { reduceProgram } from "./fuzz/syntax-mutation.ts";
import { RUNNING_GOALS, RUNNING_SIZES, writeRunning } from "./fuzz/syntax-running.ts";
import type { RunningGoal } from "./fuzz/syntax-running.ts";
import { Choices } from "./fuzz/syntax.ts";
import { isMainModule } from "./main-module.ts";

interface Answer {
	/** Whether V8 or the evaluation of the records can't run the program at all. */
	readonly kind: "equal" | "different" | "invalid" | "unsupported";
	readonly engine?: ReadonlyArray<string>;
	readonly records?: ReadonlyArray<string>;
	readonly reason?: string;
}

const isSame = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
	JSON.stringify(left) === JSON.stringify(right);

function answerOf(goal: RunningGoal, source: string): Answer {
	let engine: ReadonlyArray<string>;
	try {
		engine = traceInEngine(goal, source);
	} catch (error) {
		return { kind: "invalid", reason: String(error) };
	}
	try {
		const records = traceOfRecords(goal, source);
		return isSame(engine, records)
			? { kind: "equal" }
			: { kind: "different", engine, records };
	} catch (error) {
		if (error instanceof Unsupported)
			return { kind: "unsupported", reason: error.message };
		// A function can declare a name twice where a module can't.
		if (readFor(goal)(source) === undefined)
			return { kind: "invalid", reason: String(error) };
		return { kind: "different", engine, records: [`crashes: ${String(error)}`] };
	}
}

/** A program that ends can still meet its time limit on a busy machine, but hardly twice. */
function steadyAnswerOf(goal: RunningGoal, source: string): Answer {
	const answer = answerOf(goal, source);
	return answer.records?.[0]?.includes("timed out") === true
		? answerOf(goal, source)
		: answer;
}

const readFor = (goal: RunningGoal) =>
	goal === "module"
		? readSyntaxFor("written.mjs", "module")
		: readSyntaxFor("written.js", goal === "commonjs" ? "commonjs" : "sloppy");

const isFunction = (goal: RunningGoal) => goal === "function" || goal === "suspending";

/** Whether each function and class that a reduction left still has the number that tells it apart. */
function hasItsMarks(goal: RunningGoal, source: string): boolean {
	const count = (pattern: RegExp) => source.match(pattern)?.length ?? 0;
	const written =
		count(/\b(?:function|class)\b|\basync \(\)/g) - (isFunction(goal) ? 1 : 0);
	const marked = count(/\{ (?:\d+;|\d+\(\) \{\})/g) - count(/\bconstructor\b/g);
	return written === marked;
}

/** The smallest program found that still differs, and fails to run only where it did before. */
function reduced(goal: RunningGoal, source: string, { records }: Answer): string {
	const crashes = (trace: ReadonlyArray<string> | undefined) =>
		trace?.[0]?.startsWith("crashes") === true;
	return reduceProgram(source, readFor(goal), (text) => {
		if (!hasItsMarks(goal, text)) return false;
		if (!isFunction(goal) && /\barguments\b/.test(text) && !/\barguments\b/.test(source))
			return false;
		const next = answerOf(goal, text);
		return next.kind === "different" && crashes(next.records) === crashes(records);
	});
}

/** Whether the frontend that the new one replaces does the same as that. */
function isControlSame(goal: RunningGoal, source: string, { records }: Answer): boolean {
	try {
		return isSame(records!, traceOfRecords(goal, source, lowerModuleDeclarations));
	} catch (error) {
		return records![0] === `crashes: ${String(error)}`;
	}
}

function main() {
	const { values } = parseArgs({
		options: {
			help: { type: "boolean" },
			seed: { type: "string", default: "1" },
			count: { type: "string", default: "20000" },
			seconds: { type: "string", default: "45" },
			goal: { type: "string" },
			most: { type: "string", default: "8" },
			print: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(`Usage: node scripts/frontend-running.ts [options]

Writes small programs that end by themselves and compares what V8 does with what the
unoptimized records of the frontend do. Exits with 1 when one differs.

  --seed <n>       First seed (default 1).
  --count <n>      How many programs (default 20000).
  --seconds <n>    Stops after this time (default 45).
  --goal <goal>    function, suspending, module, commonjs or script (default all).
  --most <n>       How many differences to reduce (default 8).
  --print          Shows the program and both traces of the first seed.`);
		return;
	}
	const goals = RUNNING_GOALS.filter(
		(goal) => values.goal === undefined || goal === values.goal,
	);
	if (goals.length === 0) throw new Error(`there is no goal ${values.goal}`);
	const write = (seed: number) => {
		const goal = goals[seed % goals.length]!;
		const size = RUNNING_SIZES[Math.floor(seed / goals.length) % RUNNING_SIZES.length]!;
		return { goal, source: writeRunning(new Choices(seed), size, goal) };
	};
	// A reduction can leave a promise without anything that waits for it.
	process.on("unhandledRejection", () => {});
	const first = Number(values.seed);
	if (values.print) {
		const { goal, source } = write(first);
		const engine = traceInEngine(goal, source);
		console.log(
			`${source}\n${engine.join("\n")}\n---\n${traceOfRecords(goal, source).join("\n")}`,
		);
		return;
	}
	const totals = new Map(
		goals.map((goal) => [goal, { equal: 0, different: 0, invalid: 0, unsupported: 0 }]),
	);
	const unsupported = new Map<string, number>();
	const findings = new Map<
		string,
		{ goal: RunningGoal; seed: number; source: string; isControlSame: boolean } & Answer
	>();
	const until = performance.now() + Number(values.seconds) * 1000;
	let seed = first;
	for (; seed < first + Number(values.count) && performance.now() < until; seed++) {
		const { goal, source } = write(seed);
		const answer = steadyAnswerOf(goal, source);
		totals.get(goal)![answer.kind]++;
		if (answer.kind === "unsupported")
			unsupported.set(answer.reason!, (unsupported.get(answer.reason!) ?? 0) + 1);
		if (answer.kind !== "different" || findings.size >= Number(values.most)) continue;
		const smaller = reduced(goal, source, answer);
		const again = answerOf(goal, smaller);
		// What differs only once is reported as it was seen, not as the reduction left it.
		const [text, least] =
			again.kind === "different" ? [smaller, again] : [source, answer];
		// One finding for programs that only differ in names and numbers.
		findings.set(text.replaceAll(/\b(?:[abde]|c1|\d+)\b/g, "a"), {
			goal,
			seed,
			source: text,
			isControlSame: isControlSame(goal, text, least),
			...least,
		});
	}
	console.table([...totals].map(([goal, total]) => ({ goal, ...total })));
	console.log(`seeds ${first} to ${seed - 1}`);
	for (const [reason, count] of unsupported)
		console.log(`unsupported ${count}x: ${reason}`);
	for (const {
		goal,
		seed: at,
		source,
		engine,
		records,
		isControlSame: isOld,
	} of findings.values())
		console.log(
			`\n${goal}, seed ${at}${isOld ? ", also in the control" : ""}\n  ${source.replaceAll(/\s+/g, " ")}\n  V8:      ${engine!.join(" | ").slice(0, 300)}\n  records: ${records!.join(" | ").slice(0, 300)}`,
		);
	const report = join(".cache", "frontend-running", `${first}.json`);
	mkdirSync(dirname(report), { recursive: true });
	writeFileSync(report, JSON.stringify([...findings.values()], null, "\t"));
	console.log(`report: ${report}`);
	process.exitCode = findings.size > 0 ? 1 : 0;
}

if (isMainModule(import.meta.url)) main();
