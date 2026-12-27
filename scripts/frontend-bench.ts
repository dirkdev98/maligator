// Temporary frontend benchmark, removed with the control frontend.
import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import type { HeapProfiler, Profiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import { version as meriyahVersion } from "meriyah";
import type { ESTree } from "meriyah";
import { DEFAULT_GRAPH, writeGraph } from "../bench/poc/scaling/graph.ts";
import { traverseEstree } from "../src/compiler/estree-traversal.ts";
import { BodyFlag, Header } from "../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../src/compiler/frontend/hir.ts";
import { lowerCandidateModule } from "../src/compiler/frontend/module.ts";
import { NameTable } from "../src/compiler/frontend/names.ts";
import { Rejection } from "../src/compiler/frontend/rejection.ts";
import { Scanner } from "../src/compiler/frontend/scanner.ts";
import { Token } from "../src/compiler/frontend/tokens.ts";
import { lowerModuleDeclarations } from "../src/compiler/source.ts";
import { verifySsa } from "../src/compiler/verify-ssa.ts";
import { FrontendTrace, SourceProfile } from "../src/driver/frontend-trace.ts";
import { hashCompilerSources } from "../src/driver/identity.ts";
import {
	analyzeOptions,
	controlGrammar,
	erasedSource,
	evidenceDigest,
	firstDifference,
	loadGoal,
	observe,
	parseCandidate,
	reportPath,
	sourcePaths,
} from "../tests/compiler/frontend-evidence.ts";
import type { SourceInput } from "../tests/compiler/frontend-evidence.ts";
import { topLevelFunctions } from "../tests/compiler/frontend-plans.ts";

const SIDES = ["candidate", "control"] as const;
const STAGES = ["scan", "parse", "ssa"] as const;
type Side = (typeof SIDES)[number];
type Stage = (typeof STAGES)[number];
/** Meriyah on JavaScript that has its types erased already. It is only a parser. */
type Subject = Side | "meriyah";

const WARM_PASSES = 4;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean" },
		plan: { type: "boolean" },
		rounds: { type: "string", default: "5" },
		warmup: { type: "string", default: "2" },
		scope: { type: "string", default: "functions" },
		fresh: { type: "boolean" },
		profile: { type: "boolean" },
		"baseline-json": { type: "string" },
		images: { type: "boolean" },
		worker: { type: "string" },
	},
});
const scope = values.scope;
if (scope !== "functions" && scope !== "whole")
	throw new Error("--scope must be functions or whole");
const rounds = Number(values.rounds);
const warmup = Number(values.warmup);
if (
	!Number.isSafeInteger(rounds) ||
	rounds < 1 ||
	!Number.isSafeInteger(warmup) ||
	warmup < 0
)
	throw new Error("Provide positive --rounds and nonnegative --warmup integers");
if (values.help) {
	console.log(`Usage: node scripts/frontend-bench.ts [--plan] [--scope=functions|whole] [--rounds=5] [--warmup=2] [--fresh | --profile] [source files or directories...]
       node scripts/frontend-bench.ts --images [--baseline-json JSON] [workload names...]
Scanner timing uses the same erased JavaScript and contextual token boundaries.
The function scope times accepted top-level excerpts. The whole scope times intact files.
SSA includes verification. V8 allocation sampling is a separate instrumented pass.
--fresh takes each sample in a process of its own, sides in rotating order: a cold pass, then
--warmup passes that don't count and ${WARM_PASSES} that do. It adds Meriyah alone to the parse stage.`);
	process.exit(0);
}

const script = fileURLToPath(import.meta.url);
const frozenLarge =
	".cache/parser-rewrite/prettier-input/node_modules/prettier/plugins/flow.mjs";
const meriyahPath = fileURLToPath(import.meta.resolve("meriyah"));
const roots =
	positionals.length > 0
		? positionals
		: ["src", existsSync(frozenLarge) ? frozenLarge : meriyahPath];

interface LexPlan {
	readonly text: string;
	readonly tokens: number;
	readonly regexAfter: ReadonlyArray<number>;
	readonly regexStarts: ReadonlyArray<number>;
	readonly templateStarts: ReadonlyArray<number>;
}

interface MeriyahLexer {
	readonly Parser: new (
		text: string,
		options: { webcompat: boolean },
	) => {
		index: number;
		tokenIndex: number;
		getToken(): number;
		setToken(token: number): void;
	};
	readonly skipHashBang: (parser: MeriyahParser) => void;
	readonly nextToken: (parser: MeriyahParser, context: number) => void;
	readonly scanTemplateTail: (parser: MeriyahParser, context: number) => number;
}

type MeriyahParser = InstanceType<MeriyahLexer["Parser"]>;
let meriyahLexer: MeriyahLexer | undefined;
const MERIYAH_LEXER = {
	end: 1048576,
	regexp: 65540,
	strict: 1,
	moduleStrict: 3,
	scanRegExp: 32,
};

async function loadMeriyahLexer() {
	// Meriyah's public onToken builds an AST. Expose its pinned lexer in memory for lexer-only samples.
	if (meriyahVersion !== "7.4.2")
		throw new Error(`The lexer adapter expects Meriyah 7.4.2, got ${meriyahVersion}`);
	const source = readFileSync(meriyahPath, "utf8");
	const exports = "export { Parser, skipHashBang, nextToken, scanTemplateTail };";
	const url = `data:text/javascript;base64,${Buffer.from(`${source}\n${exports}`).toString("base64")}`;
	meriyahLexer = (await import(url)) as MeriyahLexer;
}

function prepareLex(input: SourceInput, text: string): LexPlan {
	const regexAfter: Array<number> = [];
	const regexStarts: Array<number> = [];
	const templateStarts: Array<number> = [];
	let previousEnd = 0;
	let tokens = 0;
	controlGrammar(input, text, (kind, start, end) => {
		// Meriyah reads the token after a directive again, as `"use strict"` can change it.
		if (start < previousEnd) return;
		if (kind === "RegularExpression") {
			regexAfter.push(previousEnd);
			regexStarts.push(start);
		}
		if (kind === "TemplateLiteral" && text[start] === "}") templateStarts.push(start);
		previousEnd = end;
		tokens++;
	});
	return { text, tokens, regexAfter, regexStarts, templateStarts };
}

interface Unit extends SourceInput {
	readonly key: string;
}

interface ScanUnit {
	readonly input: Unit;
	readonly plan: LexPlan;
}

interface Scanning {
	readonly input: Unit;
	readonly text: string;
	readonly regexAfter: ReadonlySet<number>;
	readonly regexStarts: ReadonlySet<number>;
	readonly templateStarts: ReadonlySet<number>;
}

function scanning({ input, plan }: ScanUnit): Scanning {
	return {
		input,
		text: plan.text,
		regexAfter: new Set(plan.regexAfter),
		regexStarts: new Set(plan.regexStarts),
		templateStarts: new Set(plan.templateStarts),
	};
}

function scanCandidate({ input, text, regexStarts, templateStarts }: Scanning): number {
	const scanner = new Scanner(text, {
		module: input.goal === "module",
		names: new NameTable(0),
		onError(message, start, end) {
			throw new Rejection("syntax", message, start, end);
		},
	});
	let tokens = 0;
	while (scanner.scan() !== Token.EndOfFile) {
		const start = scanner.tokenStart;
		if (regexStarts.has(start)) scanner.rescanSlash();
		else if (templateStarts.has(start)) scanner.rescanTemplateContinuation();
		else if (scanner.token === Token.GreaterThan) scanner.rescanGreaterThan();
		// Meriyah has a token for the `#` of a private name and one for the name.
		tokens += scanner.token === Token.PrivateName ? 2 : 1;
	}
	return tokens;
}

function scanControl({
	input,
	text,
	regexAfter,
	regexStarts,
	templateStarts,
}: Scanning): number {
	const { Parser, nextToken, skipHashBang, scanTemplateTail } = meriyahLexer!;
	const base =
		input.goal === "module"
			? MERIYAH_LEXER.moduleStrict
			: input.goal === "strict"
				? MERIYAH_LEXER.strict
				: 0;
	const parser = new Parser(text, { webcompat: input.goal !== "module" });
	skipHashBang(parser);
	let tokens = 0;
	let after = 0;
	for (;;) {
		nextToken(parser, base | (regexAfter.has(after) ? MERIYAH_LEXER.scanRegExp : 0));
		if (parser.getToken() === MERIYAH_LEXER.end) return tokens;
		// Some directive rescans in the full parser start from a different stored token end.
		if (regexStarts.has(parser.tokenIndex) && parser.getToken() !== MERIYAH_LEXER.regexp)
			throw new Error(`Meriyah lexer context differs at ${parser.tokenIndex}`);
		if (templateStarts.has(parser.tokenIndex))
			parser.setToken(scanTemplateTail(parser, base));
		after = parser.index;
		tokens++;
	}
}

/** A field initializer or a constructor that the source has none for is no function node of ESTree. */
const UNWRITTEN = BodyFlag.fieldInitializer | BodyFlag.implicitConstructor;

function hirFunctions(root: ReturnType<typeof parseCandidate>): number {
	if (root instanceof Rejection) throw root;
	const pending: Array<FunctionHir> = [...root.functions, ...root.program.functions];
	let count = 0;
	while (pending.length) {
		const each = pending.pop()!;
		if ((each.body[Header.flags]! & UNWRITTEN) === 0) count++;
		for (const child of each.functions) pending.push(child);
	}
	return count;
}

function estreeFunctions(ast: ESTree.Program): number {
	let count = 0;
	traverseEstree(ast, (node) => {
		if (
			node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression"
		)
			count++;
		return true;
	});
	return count;
}

function lower(side: Side, { file, text, goal }: Unit, trace?: FrontendTrace) {
	const options = analyzeOptions(goal);
	const profile = trace && new SourceProfile(file);
	const lowered =
		side === "candidate"
			? lowerCandidateModule(file, "dependency", text, options, { frontend: profile })
			: lowerModuleDeclarations(file, "dependency", text, options, profile);
	let functions = 0;
	let families = 0;
	let operations = 0;
	const verifyStart = profile?.now();
	for (const record of lowered.declarations)
		for (const { ir } of record.families.values()) {
			verifySsa(ir);
			families++;
			operations += ir.length;
			functions += Number(ir.kind === "function");
		}
	if (trace && profile && verifyStart !== undefined) {
		profile.add("verify", profile.now() - verifyStart);
		trace.job(0, file, profile.take());
	}
	return { functions, families, operations, declarations: lowered.declarations.length };
}

interface Prepared {
	scan: Array<ScanUnit>;
	parse: Array<Unit>;
	ssa: Array<Unit>;
}

type Verdict = ReturnType<typeof observe<unknown>>;

interface Exclusion {
	readonly file: string;
	readonly stage: string;
	readonly candidate?: unknown;
	readonly control: unknown;
	/** Whether neither side takes the source, which leaves nothing to measure. */
	readonly agreed?: boolean;
}

function diagnostic(result: Verdict) {
	return result.status === "accepted" ? { status: result.status } : result;
}

function exclusion(
	file: string,
	stage: string,
	candidate: Verdict,
	control: Verdict,
): Exclusion {
	return {
		file,
		stage,
		candidate: diagnostic(candidate),
		control: diagnostic(control),
		agreed: candidate.status === "rejected" && control.status === "rejected",
	};
}

function prepare(files: ReadonlyArray<string>) {
	const inputs: Prepared = { scan: [], parse: [], ssa: [] };
	const differences = [];
	const excluded: Array<Exclusion> = [];
	const offered = { files: files.length, functions: 0, bytes: 0, units: 0, unitBytes: 0 };
	const counts = { scanTokens: 0, parseFunctions: 0, ssaFunctions: 0 };
	let crashes = 0;
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		offered.bytes += Buffer.byteLength(text);
		const goalResult = observe({ file, text, goal: "module" }, () =>
			loadGoal(file, text),
		);
		if (goalResult.status !== "accepted") {
			excluded.push({ file, stage: "goal", control: goalResult });
			crashes += Number(goalResult.status === "crash");
			continue;
		}
		const full: Unit = { file, text, goal: goalResult.value, key: file };
		const baseline = observe(full, () => {
			const erased = erasedSource(full);
			const ast = controlGrammar(full, erased);
			return { ast, erased };
		});
		if (baseline.status !== "accepted") {
			const candidate = observe(full, () => parseCandidate(full));
			excluded.push(exclusion(file, "control-grammar", candidate, baseline));
			crashes += Number(baseline.status === "crash");
			continue;
		}
		offered.functions += estreeFunctions(baseline.value.ast);
		const scans = observe(full, () => prepareLex(full, baseline.value.erased));
		if (scans.status === "accepted") {
			const scan = { input: full, plan: scans.value };
			const unit = scanning(scan);
			const candidate = observe(full, () => scanCandidate(unit));
			const control = observe(full, () => scanControl(unit));
			if (candidate.status === "accepted" && control.status === "accepted") {
				if (candidate.value !== scan.plan.tokens || control.value !== scan.plan.tokens)
					differences.push({
						file,
						stage: "scan",
						candidate: candidate.value,
						control: control.value,
						parserTokens: scan.plan.tokens,
					});
				inputs.scan.push(scan);
				counts.scanTokens += scan.plan.tokens;
			} else {
				excluded.push(exclusion(file, "scan", candidate, control));
				crashes += Number(candidate.status === "crash" || control.status === "crash");
			}
		} else {
			excluded.push({ file, stage: "scan-plan", control: scans });
			crashes += Number(scans.status === "crash");
		}
		const units =
			scope === "whole"
				? [full]
				: [...topLevelFunctions(baseline.value.ast)].map(([start, { end }]) => ({
						...full,
						text: text.slice(start, end),
						key: `${file}:${start}`,
					}));
		for (const unit of units) {
			offered.units++;
			offered.unitBytes += Buffer.byteLength(unit.text);
			const candidate = observe(unit, () => parseCandidate(unit));
			const control = observe(unit, () =>
				estreeFunctions(controlGrammar(unit, erasedSource(unit))),
			);
			if (candidate.status !== "accepted" || control.status !== "accepted") {
				excluded.push(exclusion(unit.key, "parse", candidate, control));
				crashes += Number(candidate.status === "crash" || control.status === "crash");
				continue;
			}
			const actual = hirFunctions(candidate.value);
			if (actual !== control.value)
				differences.push({
					file: unit.key,
					stage: "parse",
					candidate: actual,
					control: control.value,
				});
			inputs.parse.push(unit);
			counts.parseFunctions += control.value;
			const a = observe(unit, () => lower("candidate", unit));
			const b = observe(unit, () => lower("control", unit));
			if (a.status !== "accepted" || b.status !== "accepted") {
				excluded.push(exclusion(unit.key, "ssa", a, b));
				crashes += Number(a.status === "crash" || b.status === "crash");
				continue;
			}
			const difference = firstDifference(a.value, b.value);
			if (difference !== undefined)
				differences.push({
					file: unit.key,
					stage: "ssa",
					difference,
					candidate: a.value,
					control: b.value,
				});
			inputs.ssa.push(unit);
			counts.ssaFunctions += b.value.functions;
		}
	}
	return { inputs, offered, counts, differences, excluded, crashes };
}

function runner(stage: Stage, side: Subject, inputs: Prepared): () => void {
	switch (stage) {
		case "scan": {
			const units = inputs.scan.map(scanning);
			const scan = side === "candidate" ? scanCandidate : scanControl;
			return () => {
				for (const unit of units) scan(unit);
			};
		}
		case "parse": {
			if (side === "candidate")
				return () => {
					for (const unit of inputs.parse) {
						const parsed = parseCandidate(unit);
						if (parsed instanceof Rejection) throw parsed;
					}
				};
			if (side === "meriyah") {
				const erased = inputs.parse.map((unit) => [unit, erasedSource(unit)] as const);
				return () => {
					for (const [unit, text] of erased) controlGrammar(unit, text);
				};
			}
			return () => {
				for (const unit of inputs.parse) controlGrammar(unit, erasedSource(unit));
			};
		}
		case "ssa":
			if (side === "meriyah") throw new Error("Meriyah alone has no records");
			return () => {
				for (const unit of inputs.ssa) lower(side, unit);
			};
	}
}

function timed(run: () => void): number {
	const start = process.cpuUsage();
	run();
	const { user, system } = process.cpuUsage(start);
	return (user + system) / 1000;
}

function spread(samples: ReadonlyArray<number>) {
	const ordered = [...samples].sort((a, b) => a - b);
	const middle = ordered.length >>> 1;
	const median =
		ordered.length % 2 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2;
	return { median, min: ordered[0]!, max: ordered.at(-1)! };
}

async function sampledAllocation(run: () => void) {
	const session = new Session();
	session.connect();
	try {
		await session.post("HeapProfiler.startSampling", {
			samplingInterval: 16384,
			includeObjectsCollectedByMajorGC: true,
			includeObjectsCollectedByMinorGC: true,
		});
		run();
		const { profile } = await session.post("HeapProfiler.stopSampling");
		let bytes = 0;
		const pending: Array<HeapProfiler.SamplingHeapProfileNode> = [profile.head];
		while (pending.length) {
			const node = pending.pop()!;
			bytes += node.selfSize;
			pending.push(...node.children);
		}
		return bytes;
	} finally {
		session.disconnect();
	}
}

function perfAvailability() {
	if (process.platform !== "linux")
		return { available: false, reason: "Linux perf required" };
	const probe = spawnSync(
		"perf",
		["stat", "-x", ",", "-e", "instructions", "--", "true"],
		{ encoding: "utf8", timeout: 5000 },
	);
	const available = probe.status === 0 && /^\d+,.*instructions/m.test(probe.stderr ?? "");
	return {
		available,
		reason: available ? undefined : (probe.error?.message ?? probe.stderr.trim()),
	};
}

function perfControl(directory: string, command: "enable" | "disable") {
	const ctl = openSync(join(directory, "control"), "r+");
	const ack = openSync(join(directory, "ack"), "r+");
	try {
		writeSync(ctl, `${command}\n`);
		const byte = Buffer.alloc(1);
		do {
			readSync(ack, byte);
		} while (byte[0] !== 10);
	} finally {
		closeSync(ack);
		closeSync(ctl);
	}
}

const MEASURES = [
	"coldMainMs",
	"coldProcessMs",
	"coldMB",
	"coldPeakMB",
	"warmMainMs",
	"warmProcessMs",
	"warmMB",
] as const;
type FreshSample = Record<(typeof MEASURES)[number], number>;

/** Compilation and collection run on V8's own threads, so the main thread is only a part of it. */
function freshSample(run: () => void): FreshSample {
	const pass = () => {
		const allocated = getHeapStatistics().total_allocated_bytes;
		const whole = process.cpuUsage();
		const main = process.threadCpuUsage();
		run();
		const mainUsed = process.threadCpuUsage(main);
		const wholeUsed = process.cpuUsage(whole);
		return {
			main: (mainUsed.user + mainUsed.system) / 1000,
			process: (wholeUsed.user + wholeUsed.system) / 1000,
			mb: (getHeapStatistics().total_allocated_bytes - allocated) / 2 ** 20,
		};
	};
	const cold = pass();
	const coldPeakMB = process.resourceUsage().maxRSS / 1024;
	for (let index = 0; index < warmup; index++) run();
	const warm = Array.from({ length: WARM_PASSES }, pass);
	const mean = (of: keyof typeof cold) =>
		warm.reduce((sum, each) => sum + each[of], 0) / warm.length;
	return {
		coldMainMs: cold.main,
		coldProcessMs: cold.process,
		coldMB: cold.mb,
		coldPeakMB,
		warmMainMs: mean("main"),
		warmProcessMs: mean("process"),
		warmMB: mean("mb"),
	};
}

interface Worker {
	readonly mode: "profile" | "perf" | "fresh";
	readonly stage: Stage;
	readonly side: Subject;
	readonly inputFile: string;
	readonly directory: string;
}

async function worker({ mode, stage, side, inputFile, directory }: Worker) {
	const inputs = JSON.parse(readFileSync(inputFile, "utf8")) as Prepared;
	if (stage === "scan" && side === "control") await loadMeriyahLexer();
	const run = runner(stage, side, inputs);
	if (mode === "profile") {
		for (let index = 0; index < rounds; index++) run();
		return;
	}
	if (mode === "fresh") {
		console.log(JSON.stringify(freshSample(run)));
		return;
	}
	for (let index = 0; index < warmup; index++) run();
	perfControl(directory, "enable");
	try {
		run();
	} finally {
		perfControl(directory, "disable");
	}
}

function workerArgs(worker: Worker) {
	return [
		script,
		"--worker",
		JSON.stringify(worker),
		"--rounds",
		String(rounds),
		"--warmup",
		String(warmup),
	];
}

function inFreshProcess(stage: Stage, side: Subject, inputFile: string): FreshSample {
	const child = spawnSync(
		process.execPath,
		[
			...process.execArgv,
			...workerArgs({
				mode: "fresh",
				stage,
				side,
				inputFile,
				directory: dirname(inputFile),
			}),
		],
		{ encoding: "utf8", timeout: 120_000 },
	);
	if (child.status !== 0) throw new Error(child.error?.message ?? child.stderr);
	return JSON.parse(child.stdout) as FreshSample;
}

/** Every side of every stage once a round, and what the lowering adds to the parse of its round. */
function freshRows(inputs: Prepared, scratch: string, faults: Array<object>) {
	const subjects: Record<Stage, ReadonlyArray<Subject>> = {
		scan: SIDES,
		parse: [...SIDES, "meriyah"],
		ssa: SIDES,
	};
	const none: Prepared = { scan: [], parse: [], ssa: [] };
	const stages = STAGES.filter((stage) => inputs[stage].length > 0).map((stage) => {
		const inputFile = join(scratch, `${stage}.json`);
		writeFileSync(inputFile, JSON.stringify({ ...none, [stage]: inputs[stage] }));
		return { stage, inputFile };
	});
	const samples = new Map<string, Array<FreshSample>>();
	const add = (stage: string, side: Subject, sample: FreshSample) => {
		const key = `${stage} ${side}`;
		samples.set(key, [...(samples.get(key) ?? []), sample]);
	};
	for (let round = 0; round < rounds; round++) {
		for (const { stage, inputFile } of stages) {
			const sides = subjects[stage];
			const first = round % sides.length;
			for (const side of [...sides.slice(first), ...sides.slice(0, first)])
				try {
					add(stage, side, inFreshProcess(stage, side, inputFile));
				} catch (error) {
					faults.push({ stage, side, round, message: String(error) });
				}
		}
		for (const side of SIDES) {
			const whole = samples.get(`ssa ${side}`)?.[round];
			const parse = samples.get(`parse ${side}`)?.[round];
			if (whole === undefined || parse === undefined) continue;
			const rest = Object.fromEntries(
				MEASURES.map((measure) => [measure, whole[measure] - parse[measure]]),
			) as FreshSample;
			add("ssa less parse", side, rest);
		}
	}
	const rows = [...samples].map(([key, of]) => {
		const stage = key.slice(0, key.lastIndexOf(" "));
		const side = key.slice(key.lastIndexOf(" ") + 1) as Subject;
		const candidate = samples.get(`${stage} candidate`)!;
		const measures = MEASURES.map((measure) => {
			const values = of.map((sample) => sample[measure]);
			const candidateLower =
				side === "candidate"
					? undefined
					: values.filter((value, round) => candidate[round]![measure] < value).length;
			return [measure, { ...spread(values), candidateLower }] as const;
		});
		return { stage, side, samples: of, measures: Object.fromEntries(measures) };
	});
	console.log(
		`Medians of ${rounds} processes, and in how many rounds the candidate was lower`,
	);
	console.table(
		rows.map(({ stage, side, measures }) => ({
			stage,
			side,
			...Object.fromEntries(
				Object.entries(measures)
					// The peaks of two processes have no meaningful difference.
					.filter(([measure]) => stage !== "ssa less parse" || measure !== "coldPeakMB")
					.map(([measure, { median, candidateLower }]) => [
						measure,
						`${median.toFixed(0)}${candidateLower === undefined ? "" : ` (${candidateLower}/${rounds})`}`,
					]),
			),
		})),
	);
	return rows;
}

function retiredInstructions(
	stage: Stage,
	side: Side,
	inputFile: string,
	directory: string,
) {
	const control = join(directory, "control");
	const ack = join(directory, "ack");
	const result = spawnSync(
		"perf",
		[
			"stat",
			"-x",
			",",
			"-e",
			"instructions",
			"-D",
			"-1",
			`--control=fifo:${control},${ack}`,
			"--",
			process.execPath,
			...workerArgs({ mode: "perf", stage, side, inputFile, directory }),
		],
		{ encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL" },
	);
	const match = /^(\d+),[^\n]*instructions/m.exec(result.stderr ?? "");
	if (result.status !== 0 || !match)
		throw new Error(result.error?.message ?? result.stderr.trim());
	return Number(match[1]);
}

function executable(program: string): string | undefined {
	for (const directory of [
		resolve("node_modules/.bin"),
		...(process.env.PATH ?? "").split(":"),
	]) {
		const file = join(directory, program);
		if (existsSync(file)) return realpathSync(file);
	}
	return undefined;
}

function tsgoTiming(inputs: ReadonlyArray<Unit>, scratch: string) {
	const local = resolve("node_modules/@typescript/native-preview/bin/tsgo");
	const bin = executable("tsgo") ?? (existsSync(local) ? local : undefined);
	if (bin === undefined || inputs.length === 0)
		return { available: false, reason: "tsgo or matched parse inputs unavailable" };
	const inputDir = join(scratch, "tsgo");
	mkdirSync(inputDir);
	const files = inputs.map(({ file, text }, index) => {
		const suffix = /\.[cm]?[jt]s$/.exec(file)?.[0] ?? ".js";
		const target = join(inputDir, `source-${index}${suffix}`);
		writeFileSync(target, text);
		return target;
	});
	const project = join(inputDir, "tsconfig.json");
	writeFileSync(
		project,
		JSON.stringify({
			compilerOptions: {
				noCheck: true,
				noEmit: true,
				noLib: true,
				noResolve: true,
				allowJs: true,
				types: [],
			},
			files,
		}),
	);
	const invoke = (args: Array<string>) => {
		const start = performance.now();
		const result = spawnSync(bin, args, { encoding: "utf8", timeout: 120_000 });
		return { ms: performance.now() - start, ...result };
	};
	const start = () => invoke(["--version"]);
	const parse = () => invoke(["--project", project, "--extendedDiagnostics"]);
	const version = start();
	if (version.status !== 0)
		return { available: false, reason: version.error?.message ?? version.stderr };
	for (let index = 0; index < warmup; index++) parse();
	const samples = [];
	const faults = [];
	for (let index = 0; index < rounds; index++) {
		const [startup, actual] =
			index % 2 === 0 ? [start(), parse()] : [parse(), start()].reverse();
		const parsed = /^Parse time:\s*([\d.]+)s/m.exec(actual!.stdout);
		if (startup!.status !== 0 || actual!.status !== 0 || !parsed)
			faults.push({
				exit: actual!.status,
				error: actual!.error?.message,
				output: `${actual!.stdout}\n${actual!.stderr}`.slice(0, 1000),
			});
		else
			samples.push({
				startupMs: startup!.ms,
				processMs: actual!.ms,
				adjustedMs: actual!.ms - startup!.ms,
				reportedParseMs: Number(parsed[1]) * 1000,
			});
	}
	return {
		available: true,
		version: version.stdout.trim(),
		files: files.length,
		samples,
		faults,
		boundary:
			"tsgo process wall time less --version wall time, includes file I/O and process bookkeeping",
	};
}

function selfTime(profile: Profiler.Profile) {
	const compiler = new URL("../src/compiler/", import.meta.url).href;
	const nodes = new Map(
		profile.nodes.map((node) => [node.id, { ...node.callFrame, selfUs: 0 }]),
	);
	for (const [index, id] of (profile.samples ?? []).entries())
		nodes.get(id)!.selfUs += profile.timeDeltas?.[index] ?? 0;
	return [...nodes.values()]
		.filter(({ url }) => url.startsWith(compiler))
		.sort((a, b) => b.selfUs - a.selfUs)
		.slice(0, 10)
		.map(({ functionName, url, lineNumber, selfUs }) => ({
			function: functionName || "(anonymous)",
			file: url || "(runtime)",
			line: lineNumber + 1,
			selfMs: selfUs / 1000,
		}));
}

function profileCandidate(inputs: Prepared, inputFile: string, output: string) {
	const stage: Stage = inputs.ssa.length ? "ssa" : "parse";
	const file = `${output}.cpuprofile`;
	const child = spawnSync(
		process.execPath,
		[
			"--cpu-prof",
			"--cpu-prof-dir",
			resolve(dirname(file)),
			"--cpu-prof-name",
			file.split("/").at(-1)!,
			...workerArgs({
				mode: "profile",
				stage,
				side: "candidate",
				inputFile,
				directory: dirname(file),
			}),
		],
		{ encoding: "utf8", timeout: 120_000 },
	);
	if (child.status !== 0) throw new Error(child.error?.message ?? child.stderr);
	const entries = selfTime(JSON.parse(readFileSync(file, "utf8")) as Profiler.Profile);
	console.table(entries);
	console.log(file);
	return { stage, file, entries };
}

function preparationCoverage(
	inputs: Prepared,
	offered: ReturnType<typeof prepare>["offered"],
) {
	const bytes = (units: ReadonlyArray<Unit>) =>
		units.reduce((sum, unit) => sum + Buffer.byteLength(unit.text), 0);
	return {
		scan: {
			files: inputs.scan.length,
			bytes: inputs.scan.reduce(
				(sum, unit) => sum + Buffer.byteLength(unit.plan.text),
				0,
			),
			offeredFiles: offered.files,
			offeredBytes: offered.bytes,
		},
		parse: {
			units: inputs.parse.length,
			bytes: bytes(inputs.parse),
			offeredUnits: offered.units,
			offeredBytes: offered.unitBytes,
			allSourceBytes: offered.bytes,
		},
		ssa: {
			units: inputs.ssa.length,
			bytes: bytes(inputs.ssa),
			offeredUnits: offered.units,
			offeredBytes: offered.unitBytes,
			allSourceBytes: offered.bytes,
		},
	};
}

/** Both sides in this process, in alternating order, on top of what the optional tools count. */
async function measureTogether(
	{ inputs, counts }: ReturnType<typeof prepare>,
	coverage: ReturnType<typeof preparationCoverage>,
	output: string,
	scratch: string,
	faults: Array<object>,
) {
	const inputFile = join(scratch, "selection.json");
	writeFileSync(inputFile, JSON.stringify(inputs));
	const perf = perfAvailability();
	if (perf.available) {
		const fifo = spawnSync("mkfifo", [join(scratch, "control"), join(scratch, "ack")], {
			encoding: "utf8",
		});
		if (fifo.status !== 0) throw new Error(fifo.error?.message ?? fifo.stderr);
	}
	const rows = [];
	for (const stage of STAGES) {
		if (!inputs[stage].length) continue;
		const run = {
			candidate: runner(stage, "candidate", inputs),
			control: runner(stage, "control", inputs),
		};
		const cpu = { candidate: [] as Array<number>, control: [] as Array<number> };
		const instructions = { candidate: [] as Array<number>, control: [] as Array<number> };
		for (let index = 0; index < warmup + rounds; index++) {
			for (const side of index % 2 ? [...SIDES].reverse() : SIDES) {
				try {
					if (index < warmup) run[side]();
					else cpu[side].push(timed(run[side]));
				} catch (error) {
					faults.push({ stage, side, round: index, message: String(error) });
				}
			}
		}
		if (perf.available) {
			for (let index = 0; index < rounds; index++)
				for (const side of index % 2 ? [...SIDES].reverse() : SIDES)
					try {
						instructions[side].push(retiredInstructions(stage, side, inputFile, scratch));
					} catch (error) {
						faults.push({
							stage,
							side,
							round: index,
							counter: "instructions",
							message: String(error),
						});
					}
		}
		for (const side of SIDES) {
			if (!cpu[side].length) continue;
			const cpuMs = spread(cpu[side]);
			const work =
				stage === "scan"
					? counts.scanTokens
					: stage === "parse"
						? counts.parseFunctions
						: counts.ssaFunctions;
			const trace = stage === "ssa" ? new FrontendTrace() : undefined;
			let sampledBytes: number | undefined;
			if (trace) {
				try {
					for (const unit of inputs.ssa) lower(side, unit, trace);
					sampledBytes = await sampledAllocation(run[side]);
				} catch (error) {
					faults.push({
						stage,
						side,
						counter: "allocation/trace",
						message: String(error),
					});
				}
			}
			rows.push({
				stage,
				side,
				cpuMs,
				cpuSamplesMs: cpu[side],
				instructions: instructions[side],
				nanosecondsPerUnit: work ? (cpuMs.median * 1e6) / work : undefined,
				bytesPerSecond:
					stage === "scan" && cpuMs.median
						? (coverage.scan.bytes * 1000) / cpuMs.median
						: undefined,
				sampledBytes,
				trace: trace?.report(),
			});
		}
	}
	console.table(
		rows.map(
			({
				stage,
				side,
				cpuMs,
				nanosecondsPerUnit,
				bytesPerSecond,
				sampledBytes,
				instructions,
			}) => ({
				stage,
				side,
				medianCpuMs: cpuMs.median.toFixed(3),
				cpuMsRange: `${cpuMs.min.toFixed(3)}..${cpuMs.max.toFixed(3)}`,
				nsPerUnit: nanosecondsPerUnit?.toFixed(1),
				bytesPerSecond: bytesPerSecond?.toFixed(0),
				sampledBytes,
				medianInstructions: instructions.length ? spread(instructions).median : undefined,
			}),
		),
	);
	const tsgo = tsgoTiming(inputs.parse, scratch);
	if (tsgo.available && tsgo.samples!.length)
		console.table([
			{
				stage: "tsgo parse process",
				files: tsgo.files,
				...spread(tsgo.samples!.map(({ adjustedMs }) => adjustedMs)),
			},
		]);
	else if (!tsgo.available) console.log(tsgo.reason);
	if (!perf.available) console.log(`Retired instructions unavailable (${perf.reason})`);
	let profile;
	if (values.profile && inputs.parse.length)
		try {
			profile = profileCandidate(inputs, inputFile, output);
		} catch (error) {
			faults.push({ stage: "profile", message: String(error) });
		}
	return { rows, perf, tsgo, profile };
}

async function benchmark(output: string, scratch: string) {
	const files = sourcePaths(roots);
	await loadMeriyahLexer();
	const prepared = prepare(files);
	const { inputs, offered, counts, differences, excluded, crashes } = prepared;
	const coverage = preparationCoverage(inputs, offered);
	console.table(coverage);
	const faults: Array<object> = [];
	const { rows, perf, tsgo, profile } = values.fresh
		? { rows: freshRows(inputs, scratch, faults) }
		: await measureTogether(prepared, coverage, output, scratch, faults);
	const omittedWhole = scope === "whole" && excluded.some(({ agreed }) => !agreed);
	const omittedScan = excluded.some(
		({ stage }) => stage === "scan" || stage === "scan-plan",
	);
	const failed =
		differences.length > 0 ||
		faults.length > 0 ||
		crashes > 0 ||
		omittedWhole ||
		omittedScan ||
		!inputs.scan.length ||
		!inputs.parse.length ||
		!inputs.ssa.length ||
		(tsgo?.faults?.length ?? 0) > 0;
	return {
		failed,
		scope,
		coverage,
		offered,
		counts,
		differences,
		excluded,
		faults,
		rows,
		perf,
		tsgo,
		profile,
		inputs: {
			files,
			digest: evidenceDigest(
				JSON.stringify(files.map((file) => [file, evidenceDigest(readFileSync(file))])),
			),
			measurements: Object.fromEntries(
				STAGES.map((stage) => [
					stage,
					inputs[stage].map((unit) => ("input" in unit ? unit.input.key : unit.key)),
				]),
			),
		},
	};
}

const IMAGE_NAMES = [
	"tiny",
	"compiler",
	"express",
	"prettier",
	"wide",
	"dominant",
] as const;

async function buildImages(directory: string) {
	const { build, buildWithCandidate } = await import("../src/driver/build.ts");
	const { Trace } = await import("../src/driver/trace.ts");
	const names = positionals.length ? positionals : IMAGE_NAMES;
	const rows = [];
	for (const name of names) {
		const entry =
			name === "tiny"
				? "bench/size/hello.mjs"
				: name === "compiler"
					? ".cache/parser-rewrite/compiler-input/src/driver/cli.ts"
					: name === "express"
						? "bench/http/express-server.cjs"
						: name === "prettier"
							? ".cache/parser-rewrite/prettier-input/prettier-cli.mjs"
							: name === "wide" || name === "dominant"
								? writeGraph(join(directory, name), { ...DEFAULT_GRAPH, variant: name })
										.entry
								: undefined;
		if (entry === undefined) throw new Error(`Unknown image workload ${name}`);
		const built = [];
		for (const side of SIDES) {
			const trace = new Trace(true);
			const output = join(directory, `${name}-${side}.image`);
			const start = performance.now();
			try {
				await (side === "candidate" ? buildWithCandidate : build)(
					{
						entry: resolve(entry),
						output,
						product: "portable",
						persistence: "off",
						store: `${output}.store`,
						schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
					},
					trace,
				);
				const frontend = trace.frontend?.report();
				if (!frontend || !trace.recordsWork)
					throw new Error("Missing verified-records trace");
				const profiles = [
					...frontend.discovery,
					...frontend.jobs.map(({ stats }) => stats),
				];
				if (side === "candidate") {
					const modules = Map.groupBy(frontend.jobs, ({ module }) => module);
					const missing = [...modules].find(
						([, jobs]) =>
							!jobs.some(({ stats }) =>
								stats.grammar.some(({ cause }) => cause === "candidate-module"),
							),
					);
					const control = profiles.find(({ grammar }) =>
						grammar.some(({ cause }) => cause === "parse"),
					);
					if (control !== undefined)
						throw new Error(
							`The candidate build entered the control grammar for ${control.source}`,
						);
					if (modules.size === 0 || missing !== undefined)
						throw new Error(
							`The candidate trace is missing a candidate parse for ${missing?.[0] ?? "any module"}`,
						);
				} else if (
					profiles.some(({ grammar }) =>
						grammar.some(({ cause }) => cause === "candidate-module"),
					)
				)
					throw new Error("The control trace entered the candidate grammar");
				const bytes = readFileSync(output);
				built.push({
					side,
					bytes,
					digest: evidenceDigest(bytes),
					ms: performance.now() - start,
					frontend,
					recordsWork: trace.recordsWork,
				});
			} catch (error) {
				built.push({ side, error: String(error), ms: performance.now() - start });
			}
		}
		const [candidate, control] = built;
		const equal =
			candidate?.bytes !== undefined &&
			control?.bytes !== undefined &&
			candidate.bytes.equals(control.bytes);
		rows.push({
			name,
			entry: relative(process.cwd(), resolve(entry)),
			equal,
			builds: built.map(({ bytes, ...record }) => ({ ...record, bytes: bytes?.length })),
		});
	}
	console.table(
		rows.map(({ name, equal, builds: [candidate, control] }) => ({
			name,
			equal,
			candidate: candidate?.digest ?? candidate?.error,
			control: control?.digest ?? control?.error,
		})),
	);
	return { failed: rows.some(({ equal }) => !equal), rows };
}

if (values.worker) {
	await worker(JSON.parse(values.worker) as Worker);
} else if (values.plan) {
	console.log(
		JSON.stringify(
			{
				roots: values.images ? (positionals.length ? positionals : IMAGE_NAMES) : roots,
				scope,
				rounds,
				warmup,
				profile: values.profile ?? false,
				mode: values.images ? "images" : "bench",
			},
			null,
			2,
		),
	);
} else {
	const output = reportPath("frontend-bench");
	mkdirSync(dirname(output), { recursive: true });
	const scratch = mkdtempSync(join(tmpdir(), "mal-frontend-bench-"));
	const start = performance.now();
	try {
		const result = values.images
			? await buildImages(scratch)
			: await benchmark(output, scratch);
		const baseline =
			values["baseline-json"] === undefined
				? undefined
				: (JSON.parse(values["baseline-json"]) as unknown);
		const elapsedMs = Math.round(performance.now() - start);
		const report = `${output}.json`;
		writeFileSync(
			report,
			JSON.stringify(
				{
					schema: 1,
					mode: values.images ? "images" : "bench",
					elapsedMs,
					baseline,
					platform: process.platform,
					arch: process.arch,
					node: process.version,
					v8: process.versions.v8,
					meriyah: meriyahVersion,
					compiler: hashCompilerSources(),
					rounds,
					warmup,
					...result,
				},
				null,
				2,
			),
		);
		console.log(`${report} (${elapsedMs} ms)`);
		process.exitCode = Number(result.failed);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
