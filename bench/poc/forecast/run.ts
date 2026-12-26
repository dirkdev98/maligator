import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { emitFamily } from "../../../src/compiler/compile.ts";
import type { TargetOptions } from "../../../src/compiler/compile.ts";
import { familyInputs, programScope, solveProgram } from "../../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../../src/compiler/graph.ts";
import type { StageProfile } from "../../../src/compiler/profile.ts";
import { analyzeModule } from "../../../src/compiler/source.ts";
import type { AnalyzedModule, ModuleOutline } from "../../../src/compiler/source.ts";
import type { JobSpan, ToolLaunch } from "../../../src/driver/trace.ts";
import { buildRecord } from "../build-record.ts";
import type { BuildRecord } from "../build-record.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	resultDirectory,
	writeResult,
} from "../manifest.ts";
import type { RunManifest } from "../manifest.ts";
import {
	cli,
	cpuMs,
	matchesOracle,
	oracle,
	resolvePack,
	round,
} from "../scaling/harness.ts";
import type { Expected, TraceDocument as HarnessTrace } from "../scaling/harness.ts";
import {
	ANALYZE_FEATURES,
	atLine,
	EMIT_FEATURES,
	fitJobCosts,
	line,
	moduleJobs,
	predictModule,
	resolvedCompileSlots,
	simulate,
} from "./model.ts";
import type { Features, JobCostModel, ModuleJobs, ObservedJob } from "./model.ts";
import { checkProvenance, graphFile } from "./provenance.ts";
import { drawSample, sampleFidelity } from "./sample.ts";
import type { GraphSample } from "./sample.ts";
import { calibrate, driverTree, synthesize } from "./synthesize.ts";
import type { Calibration, SynthesizedProgram } from "./synthesize.ts";

/**
 * PoC section 6: does a large cold build fit B1 and B4? Programs synthesized from
 * 1% and 10% samples of the frozen legacy graph are built cold at one and four slots;
 * the per-job costs they show are fitted against graph features and replayed over the
 * full graph's modules to predict the full sample. The prediction is written as its
 * own result before the full sample is synthesized or built; then the full sample
 * runs once and the second result compares both.
 *
 *   node bench/poc/forecast/run.ts [--phase all|project|verify|pairs|slots] [--seed 1]
 *     [--projection <result.json>] [--pairs 10] [--slots 1,4] [--pack <pack.json>]
 *     [--dry-run]
 *
 * `--dry-run` runs the projection phase and prints it instead of writing a result.
 * `--phase pairs` alternates timed cold builds of the full sample at one and four
 * slots, ABBA, for `--pairs` rounds, and reports paired medians with a bootstrap 95%
 * interval: the comparison for a quiet machine.
 * `--phase slots` runs traced cold builds of the full sample at each of `--slots`, in
 * rotating order for `--pairs` rounds, and reports where the time went per slot
 * count: through records and publication, CPU, the coordinator's exclusive time,
 * idle slot time, the serial tail and each participant's busy time.
 *
 * Every timed build is a fresh CLI process on a fresh store, without `--trace`, under
 * `/usr/bin/time -l` and `nice -n 15`; a separate traced build of the same
 * configuration supplies stages, job spans and the dependency chain. One run per
 * configuration: all numbers are indicative, Node-hosted and synthetic.
 */

type TraceDocument = HarnessTrace & { readonly launches: ReadonlyArray<ToolLaunch> };

const { values } = parseArgs({
	options: {
		phase: { type: "string", default: "all" },
		seed: { type: "string", default: "1" },
		projection: { type: "string" },
		pairs: { type: "string", default: "10" },
		slots: { type: "string", default: "1,4" },
		pack: { type: "string" },
		"dry-run": { type: "boolean", default: false },
	},
});
const PHASE = values.phase;
if (
	PHASE !== "all" &&
	PHASE !== "project" &&
	PHASE !== "verify" &&
	PHASE !== "pairs" &&
	PHASE !== "slots"
)
	throw new Error(`unknown phase ${PHASE}`);
const SEED = Number(values.seed);
const SAMPLES = [0.01, 0.1] as const;
const SLOTS = [1, 4] as const;
const INPUTS = [["7"], ["-3"], ["123456"]];
const scratch = path.join(repositoryRoot, ".cache", "poc", "forecast");
const forecastResults = resultDirectory("forecast");

/** B1 and B4 limits on the reference host, in milliseconds and bytes. */
const BUDGET = {
	recordsMs: 3000,
	publicationMs: 4000,
	cpuThroughRecordsMs: 9000,
	oneSlotRecordsMs: 8000,
	speedupAt4: 2.5,
	speedupAt4Publication: 2,
	cpuRatioAt4: 1.15,
	rssOneSlotBytes: 2.5 * 2 ** 30,
	rssFourSlotsBytes: 3.5 * 2 ** 30,
	stages: {
		start: { oneSlotMs: 300, fourSlotCpuMs: 350 },
		parse: { oneSlotMs: 600, fourSlotCpuMs: 700 },
		ssa: { oneSlotMs: 1050, fourSlotCpuMs: 1150 },
		facts: { oneSlotMs: 1150, fourSlotCpuMs: 1350 },
		optimize: { oneSlotMs: 1500, fourSlotCpuMs: 1650 },
		plan: { oneSlotMs: 900, fourSlotCpuMs: 1000 },
		emit: { oneSlotMs: 2000, fourSlotCpuMs: 2250 },
		persist: { oneSlotMs: 500, fourSlotCpuMs: 550 },
	},
} as const;

const graph = readLegacyGraph(graphFile);
const pack = resolvePack(values.pack);
const packManifest = JSON.parse(readFileSync(pack, "utf8")) as {
	minimumOs: string;
	sdk: { version: string };
};
const target: TargetOptions = {
	minimumOs: packManifest.minimumOs,
	sdk: packManifest.sdk.version,
	arch: "arm64",
};

function label(fraction: number): string {
	return fraction === 1 ? "full" : `${Math.round(fraction * 100)}pct`;
}

function slotArgs(slots: number): Array<string> {
	return slots === 1
		? ["--workers", "0"]
		: ["--workers", String(slots - 1), "--coordinator-compiles"];
}

interface TimedBuild {
	readonly slots: number;
	readonly status: number | null;
	readonly wallMs: number;
	readonly userMs: number;
	readonly systemMs: number;
	readonly maxRssBytes: number;
	readonly instructionsRetired: number | undefined;
	readonly peakFootprintBytes: number | undefined;
	readonly outputMatchesNode: boolean;
}

/** One cold build in a fresh process and store, timed from spawn to exit, no trace. */
function timedBuild(
	program: SynthesizedProgram,
	slots: number,
	expected: ReadonlyArray<Expected>,
): TimedBuild {
	const directory = path.join(path.dirname(program.root), `timed-${slots}`);
	rmSync(directory, { recursive: true, force: true });
	const output = path.join(directory, "out", "app");
	const started = performance.now();
	const result = spawnSync(
		"/usr/bin/time",
		[
			"-l",
			"/usr/bin/nice",
			"-n",
			"15",
			process.execPath,
			cli,
			"build",
			program.entry,
			"-o",
			output,
			"--pack",
			pack,
			"--store",
			path.join(directory, "store"),
			...slotArgs(slots),
		],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	const wallMs = performance.now() - started;
	const stderr = result.stderr;
	if (result.status !== 0)
		throw new Error(
			`timed build at ${slots} slots failed (${result.status}):\n${stderr}`,
		);
	const times = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(stderr);
	const number = (pattern: RegExp) => {
		const match = pattern.exec(stderr);
		return match ? Number(match[1]) : undefined;
	};
	const check = matchesOracle(output, expected);
	return {
		slots,
		status: result.status,
		wallMs,
		userMs: Number(times?.[2]) * 1000,
		systemMs: Number(times?.[3]) * 1000,
		maxRssBytes: number(/(\d+)\s+maximum resident set size/) ?? Number.NaN,
		instructionsRetired: number(/(\d+)\s+instructions retired/),
		peakFootprintBytes: number(/(\d+)\s+peak memory footprint/),
		outputMatchesNode: check.ok,
	};
}

/** The same build with `--trace`, for stages, job spans and the dependency chain only. */
function tracedBuild(
	program: SynthesizedProgram,
	directoryId: number,
	args: ReadonlyArray<string> = slotArgs(directoryId),
): TraceDocument {
	const directory = path.join(path.dirname(program.root), `traced-${directoryId}`);
	rmSync(directory, { recursive: true, force: true });
	const traceFile = path.join(directory, "trace.json");
	const result = spawnSync(
		"/usr/bin/nice",
		[
			"-n",
			"15",
			process.execPath,
			cli,
			"build",
			program.entry,
			"-o",
			path.join(directory, "out", "app"),
			"--pack",
			pack,
			"--store",
			path.join(directory, "store"),
			"--trace",
			traceFile,
			...args,
		],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	if (result.status !== 0 || !existsSync(traceFile))
		throw new Error(
			`traced build at ${args.join(" ")} failed (${result.status}):\n${result.stderr}`,
		);
	return JSON.parse(readFileSync(traceFile, "utf8")) as TraceDocument;
}

function moduleIndexOf(id: string): number | undefined {
	const match = /^lib\/m(\d+)\.js$/.exec(id);
	return match ? Number(match[1]) : undefined;
}

/** Where a traced build spent its time and CPU, in the B1 vocabulary where it applies. */
function traceMetrics(trace: TraceDocument, slots: number) {
	const t = trace.timings as Record<string, number>;
	const jobs = trace.jobs.filter(
		(job) =>
			job.startedMs !== undefined &&
			job.finishedMs !== undefined &&
			job.type !== "release",
	);
	const busy = (job: JobSpan) => job.finishedMs! - job.startedMs!;
	const window = (job: JobSpan) =>
		Math.max(
			0,
			Math.min(job.finishedMs!, t.records!) - Math.max(job.startedMs!, t.buildStart!),
		);
	const busyThroughRecords = jobs.reduce((sum, job) => sum + window(job), 0);
	const slotMs = slots * (t.records! - t.buildStart!);
	const byJob = new Map(jobs.map((job) => [job.job, job]));
	// The driver records a parent only for emit jobs. A discovered module's compile job
	// became ready while the coordinator handled its importer's reply, so that reply,
	// the latest received before the job was ready, is its parent.
	const received = [...jobs].sort((left, right) => left.receivedMs! - right.receivedMs!);
	const discoveredBy = (job: JobSpan): JobSpan | undefined => {
		let found: JobSpan | undefined;
		for (const candidate of received) {
			if (candidate.receivedMs! > job.readyMs + 0.5) break;
			if (candidate.job !== job.job) found = candidate;
		}
		return found;
	};
	const memo = new Map<number, { jobs: number; busyMs: number }>();
	const chainOf = (job: JobSpan): { jobs: number; busyMs: number } => {
		const known = memo.get(job.job);
		if (known) return known;
		const parent = job.parent === undefined ? discoveredBy(job) : byJob.get(job.parent);
		const above = parent ? chainOf(parent) : { jobs: 0, busyMs: 0 };
		const chain = { jobs: above.jobs + 1, busyMs: above.busyMs + busy(job) };
		memo.set(job.job, chain);
		return chain;
	};
	let chain = { jobs: 0, busyMs: 0 };
	for (const job of [...jobs].sort((left, right) => left.readyMs - right.readyMs)) {
		const value = chainOf(job);
		if (value.busyMs > chain.busyMs) chain = value;
	}
	const firstStart = Math.min(...jobs.map((job) => job.startedMs!));
	const lastFinish = Math.max(...jobs.map((job) => job.finishedMs!));
	const inline = jobs.filter((job) => job.participant === 0);
	const jobCpuMs = jobs.reduce((sum, job) => sum + (job.cpuUs ?? 0), 0) / 1000;
	const inlineCpuMs = inline.reduce((sum, job) => sum + (job.cpuUs ?? 0), 0) / 1000;
	const cpuBuildToRecordsMs = cpuMs(trace.cpu.records) - cpuMs(trace.cpu.buildStart);
	const coordinatorOverheadMs =
		cpuMs(trace.coordinatorCpu.records) -
		cpuMs(trace.coordinatorCpu.buildStart) -
		inlineCpuMs;
	const stageMs: Record<string, number> = {};
	for (const stage of trace.stages)
		stageMs[stage.name] = (stageMs[stage.name] ?? 0) + stage.endMs - stage.startMs;
	const entryJob = jobs.find((job) => job.module === "main.js" && job.type === "compile");
	const launched = trace.workerThreads.filter((worker) => !worker.reused);
	const participantBusyMs: Record<number, number> = {};
	for (const job of jobs)
		participantBusyMs[job.participant!] =
			(participantBusyMs[job.participant!] ?? 0) + window(job);
	return {
		slots,
		marksMs: {
			buildStart: t.buildStart!,
			records: t.records!,
			published: t.published!,
			exit: t.exit!,
		},
		buildThroughRecordsMs: t.records! - t.buildStart!,
		buildThroughPublicationMs: t.published! - t.buildStart!,
		/** Job time per participant within build start to records; 0 is the coordinator. */
		participantBusyMs,
		cpuMs: {
			startup: cpuMs(trace.cpu.buildStart),
			throughRecords: cpuMs(trace.cpu.records),
			buildToRecords: cpuBuildToRecordsMs,
			jobs: jobCpuMs,
			analyze: jobs.reduce((sum, job) => sum + (job.analyzeMs ?? 0), 0),
			emit: jobs.reduce((sum, job) => sum + (job.emitMs ?? 0), 0),
			coordinatorOverhead: coordinatorOverheadMs,
			/** Process CPU through records outside jobs and the coordinator: GC and runtime threads. */
			otherThreads: cpuBuildToRecordsMs - jobCpuMs - coordinatorOverheadMs,
			recordsToPublished: cpuMs(trace.cpu.published) - cpuMs(trace.cpu.records),
			publishedToExit: cpuMs(trace.cpu.exit) - cpuMs(trace.cpu.published),
		},
		stageMs,
		toolLaunchMs: trace.launches.reduce((total, launch) => total + launch.durationMs, 0),
		jobs: jobs.length,
		busyThroughRecordsMs: busyThroughRecords,
		idleSlotMsThroughRecords: slotMs - busyThroughRecords,
		overlap: jobs.reduce((sum, job) => sum + busy(job), 0) / (lastFinish - firstStart),
		criticalChain: chain,
		serialBeforeFirstJobMs: firstStart - t.buildStart!,
		serialAfterLastJobMs: t.records! - lastFinish,
		largestJobMs: Math.max(...jobs.map(busy)),
		entryJobMs: entryJob ? busy(entryJob) : 0,
		helperStartupMs: Math.max(
			0,
			...launched.map((worker) => (worker.readyMs ?? worker.startMs) - worker.startMs),
		),
		firstHelperReadyMs:
			launched.length === 0
				? undefined
				: Math.min(
						...launched.map(
							(worker) => (worker.readyMs ?? Number.POSITIVE_INFINITY) - worker.startMs,
						),
					),
		emittedObjectBytes: trace.families.reduce(
			(sum, family) => sum + family.objectSize,
			0,
		),
		emittedTextBytes: trace.families.reduce(
			(sum, family) => sum + (family.textSize ?? 0),
			0,
		),
		families: trace.families.length,
		productBytes: trace.product?.size,
		traceMaxRssBytes: trace.resources.maxRSS * 1024,
		counters: trace.counters,
	};
}

type Metrics = ReturnType<typeof traceMetrics>;

/** Job spans of a one-slot trace, joined with the graph features of their module. */
function observedJobs(
	trace: TraceDocument,
	modules: ReadonlyArray<ModuleJobs>,
): Array<ObservedJob> {
	const byModule = new Map(modules.map((module) => [module.module, module]));
	const out: Array<ObservedJob> = [];
	for (const job of trace.jobs) {
		if (job.type !== "compile" && job.type !== "emit") continue;
		const index = moduleIndexOf(job.module);
		const module = index === undefined ? undefined : byModule.get(index);
		if (!module) continue;
		out.push({
			kind: job.type,
			features: module.analyze,
			emitted: job.type === "compile" ? module.eager : module.deferred,
			analyzeMs: job.analyzeMs ?? 0,
			emitMs: job.emitMs ?? 0,
		});
	}
	return out;
}

class Stages implements StageProfile {
	readonly totals = new Map<string, number>();
	readonly #prefix: string;
	constructor(prefix: string, totals: Map<string, number>) {
		this.#prefix = prefix;
		this.totals = totals;
	}
	now(): number {
		return performance.now();
	}
	add(stage: string, elapsedMs: number): void {
		const key = `${this.#prefix}.${stage}`;
		this.totals.set(key, (this.totals.get(key) ?? 0) + elapsedMs);
	}
}

/**
 * Compiles the whole program in this process on one thread, with every compiler stage
 * timed: the stage split the CLI's job spans cannot show. Also returns the SSA sizes
 * each legacy function's body reached, against its target.
 */
function stageProfile(program: SynthesizedProgram) {
	const totals = new Map<string, number>();
	const analyze = new Stages("analyze", totals);
	const emit = new Stages("emit", totals);
	const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
	const cpuBefore = process.cpuUsage();
	const started = performance.now();
	const modules = new Map<string, AnalyzedModule>();
	for (const file of program.files) {
		if (!file.endsWith(".js")) continue;
		const text = readFileSync(path.join(program.root, file), "utf8");
		modules.set(
			file,
			analyzeModule(file, file === "main.js" ? "entry" : "dependency", text, {
				digest,
				profile: analyze,
			}),
		);
	}
	const outlines = new Map<string, ModuleOutline>(
		[...modules].map(([id, module]) => [id, module.outline]),
	);
	const solveStarted = performance.now();
	const facts = solveProgram("main.js", outlines, resolveSpecifier);
	totals.set("solve.program", performance.now() - solveStarted);
	let objectBytes = 0;
	let textBytes = 0;
	let families = 0;
	for (const module of modules.values()) {
		for (const summary of module.outline.families) {
			const emitted = emitFamily(
				module,
				summary.name,
				familyInputs(module.outline, summary, false, programScope(facts))!.inputs,
				target,
				emit,
			);
			objectBytes += emitted.object.length;
			textBytes += emitted.text.length;
			families++;
		}
	}
	const wallMs = performance.now() - started;
	const cpu = process.cpuUsage(cpuBefore);
	// Achieved SSA size per legacy function: its own family, or its closure's body.
	const achieved = program.functions.map((shape) => {
		const module = modules.get(`lib/m${shape.module}.js`)!;
		const name = shape.closure ? `f${shape.index}/inner` : `f${shape.index}`;
		const family = module.outline.families.find((entry) => entry.name === name)!;
		return { operations: family.operations, blocks: family.blocks };
	});
	const totalOperations = [...modules.values()].reduce(
		(sum, module) =>
			sum +
			module.outline.families.reduce((inner, family) => inner + family.operations, 0),
		0,
	);
	const ratios = program.functions.map(
		(shape, index) => achieved[index]!.operations / shape.targetOperations,
	);
	const blockRatios = program.functions.map(
		(shape, index) => achieved[index]!.blocks / shape.targetBlocks,
	);
	const quantiles = (list: ReadonlyArray<number>) => {
		const sorted = [...list].sort((a, b) => a - b);
		const at = (fraction: number) =>
			sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
		return { p10: at(0.1), p50: at(0.5), p90: at(0.9), max: sorted.at(-1)! };
	};
	const targetOperations = program.functions.reduce(
		(sum, shape) => sum + shape.targetOperations,
		0,
	);
	const functionOperations = achieved.reduce((sum, entry) => sum + entry.operations, 0);
	return {
		wallMs,
		cpuMs: (cpu.user + cpu.system) / 1000,
		stagesMs: Object.fromEntries([...totals].sort(([a], [b]) => a.localeCompare(b))),
		families,
		objectBytes,
		textBytes,
		shape: {
			targetOperations,
			functionOperations,
			scaffoldingOperations: totalOperations - functionOperations,
			totalOperations,
			operationsOverTarget: quantiles(ratios),
			blocksOverTarget: quantiles(blockRatios),
		},
	};
}

type Profile = ReturnType<typeof stageProfile>;

/** Total legacy features of a set of jobs. */
function sum(features: ReadonlyArray<Features>): Features {
	return features.reduce(
		(total, entry) => ({
			instructions: total.instructions + entry.instructions,
			blocks: total.blocks + entry.blocks,
			functions: total.functions + entry.functions,
			capturing: total.capturing + entry.capturing,
			callSites: total.callSites + entry.callSites,
		}),
		{ instructions: 0, blocks: 0, functions: 0, capturing: 0, callSites: 0 },
	);
}

interface SampleRun {
	readonly fraction: number;
	readonly label: string;
	readonly sample: GraphSample;
	readonly program: SynthesizedProgram;
	readonly modules: Array<ModuleJobs>;
	readonly fidelity: ReturnType<typeof sampleFidelity>;
	readonly oracle: ReadonlyArray<Expected>;
	readonly profile: Profile;
	readonly timed: Record<number, TimedBuild>;
	readonly traced: Record<number, Metrics>;
	readonly observed: Array<ObservedJob>;
	readonly records: Record<number, BuildRecord>;
}

function runSample(fraction: number, calibration: Calibration): SampleRun {
	const name = label(fraction);
	const directory = path.join(scratch, name);
	rmSync(directory, { recursive: true, force: true });
	const sample = drawSample(graph, fraction, SEED);
	const fidelity = sampleFidelity(graph, sample);
	const program = synthesize(graph, sample, path.join(directory, "program"), {
		calibration,
		inputs: INPUTS.length,
	});
	const expected = oracle(program.entry, INPUTS);
	if (expected.some((entry) => entry.status !== 0))
		throw new Error(
			`${name}: Node rejects the synthesized program: ${JSON.stringify(expected)}`,
		);
	process.stderr.write(
		`${name}: ${sample.functions.length} functions, ${sample.modules.length} modules; profiling\n`,
	);
	const profile = stageProfile(program);
	const timed: Record<number, TimedBuild> = {};
	const traced: Record<number, Metrics> = {};
	let oneSlotTrace: TraceDocument | undefined;
	const records: Record<number, BuildRecord> = {};
	for (const slots of SLOTS) {
		process.stderr.write(`${name}: timed build at ${slots} slots\n`);
		timed[slots] = timedBuild(program, slots, expected);
		if (!timed[slots].outputMatchesNode)
			throw new Error(`${name}: executable at ${slots} slots differs from Node`);
		process.stderr.write(`${name}: traced build at ${slots} slots\n`);
		const trace = tracedBuild(program, slots);
		if (slots === 1) oneSlotTrace = trace;
		records[slots] = buildRecord(trace, { label: `${name}/${slots}` });
		traced[slots] = traceMetrics(trace, slots);
	}
	const modules = moduleJobs(graph, sample);
	return {
		fraction,
		label: name,
		sample,
		program,
		modules,
		fidelity,
		oracle: expected,
		profile,
		timed,
		traced,
		observed: observedJobs(oneSlotTrace!, modules),
		records,
	};
}

/** B1 rows from the in-process stage split, scaled to the CLI's measured job CPU. */
function stageRows(profile: Profile, metrics: Metrics) {
	const stages = profile.stagesMs;
	const pick = (...names: Array<string>) =>
		names.reduce((total, name) => total + (stages[name] ?? 0), 0);
	const analyzeTotal = pick(
		"analyze.parse",
		"analyze.identify",
		"analyze.ssa",
		"analyze.summarize",
		"analyze.verify",
		"analyze.optimize",
	);
	const emitTotal = pick("emit.optimize", "emit.verify", "emit.encode", "emit.object");
	// The CLI's jobs time analysis and emission per job; the profile splits each by stage.
	const analyzeScale = analyzeTotal === 0 ? 0 : metrics.cpuMs.analyze / analyzeTotal;
	const emitScale = emitTotal === 0 ? 0 : metrics.cpuMs.emit / emitTotal;
	return {
		start: metrics.cpuMs.startup + metrics.cpuMs.coordinatorOverhead,
		parse: pick("analyze.parse", "analyze.identify") * analyzeScale,
		ssa: pick("analyze.ssa", "analyze.summarize") * analyzeScale,
		facts: undefined,
		optimize: pick("analyze.optimize") * analyzeScale + pick("emit.optimize") * emitScale,
		plan: pick("analyze.verify") * analyzeScale + pick("emit.verify") * emitScale,
		emit: pick("emit.encode", "emit.object") * emitScale,
		persist:
			(metrics.stageMs.buckets ?? 0) +
			(metrics.stageMs.release ?? 0) +
			(metrics.stageMs.persist ?? 0),
		unattributed: metrics.cpuMs.otherThreads,
	};
}

/** What the samples predict for the full graph, before the full graph is built. */
function project(
	runs: ReadonlyArray<SampleRun>,
	fullModules: ReadonlyArray<ModuleJobs>,
	fullRoots: ReadonlyArray<number>,
) {
	const fullFeatures = sum(fullModules.map((module) => module.analyze));
	const fit = (pick: (run: SampleRun) => number) =>
		line(
			runs.map(
				(run) =>
					[
						sum(run.modules.map((module) => module.analyze)).instructions,
						pick(run),
					] as const,
			),
		);
	const at = (pick: (run: SampleRun) => number) =>
		atLine(fit(pick), fullFeatures.instructions);
	const model: JobCostModel = fitJobCosts(runs.flatMap((run) => run.observed));
	// Cross-check: the 1% fit alone, predicting the 10% sample's job time.
	const small = fitJobCosts(runs[0]!.observed);
	const crossCheck = (() => {
		const large = runs[1]!;
		const predicted = large.modules.reduce(
			(total, module) => total + predictModule(small, module),
			0,
		);
		const measured = large.observed.reduce(
			(total, job) => total + job.analyzeMs + job.emitMs,
			0,
		);
		return {
			predictedJobMs: predicted,
			measuredJobMs: measured,
			error: predicted / measured - 1,
		};
	})();
	const jobMs = fullModules.reduce(
		(total, module) => total + predictModule(model, module),
		0,
	);
	const large = runs[1]!;
	const oneSlot = large.traced[1]!;
	const fourSlots = large.traced[4]!;
	// Contention: job time at four slots over one slot on the same sample.
	const inflation =
		fourSlots.cpuMs.analyze + fourSlots.cpuMs.emit === 0
			? 1
			: fourSlots.busyThroughRecordsMs / Math.max(1, oneSlot.busyThroughRecordsMs);
	const entryMs = at((run) => run.traced[1]!.entryJobMs);
	const schedule1 = simulate(fullModules, fullRoots, model, 1, 1, entryMs);
	const schedule4 = simulate(fullModules, fullRoots, model, 4, inflation, entryMs);
	const serialBefore = at((run) => run.traced[1]!.serialBeforeFirstJobMs);
	const serialAfter1 = at((run) => run.traced[1]!.serialAfterLastJobMs);
	const serialAfter4 = at((run) => run.traced[4]!.serialAfterLastJobMs);
	const startupMs = at((run) => run.traced[1]!.marksMs.buildStart);
	const helperStartupMs = fourSlots.helperStartupMs;
	const recordsToPublished = (slots: number) =>
		at(
			(run) => run.traced[slots]!.marksMs.published - run.traced[slots]!.marksMs.records,
		);
	const publishedToExit = (slots: number) =>
		at((run) => run.traced[slots]!.marksMs.exit - run.traced[slots]!.marksMs.published);
	const records1 = startupMs + serialBefore + schedule1.makespanMs + serialAfter1;
	const records4 =
		startupMs +
		serialBefore +
		Math.max(schedule4.makespanMs, helperStartupMs) +
		serialAfter4;
	// CPU through records: startup, the jobs, the coordinator's own work and other threads.
	const cpuThroughRecords = (slots: number) => {
		const startupCpu = at((run) => run.traced[slots]!.cpuMs.startup);
		const coordinator = at((run) => run.traced[slots]!.cpuMs.coordinatorOverhead);
		const otherShare =
			runs[1]!.traced[slots]!.cpuMs.otherThreads /
			Math.max(1, runs[1]!.traced[slots]!.cpuMs.jobs);
		const contention =
			slots === 1
				? 1
				: runs[1]!.traced[4]!.cpuMs.jobs / Math.max(1, runs[1]!.traced[1]!.cpuMs.jobs);
		const jobs = jobMs * contention;
		return {
			startupCpu,
			coordinator,
			jobs,
			otherThreads: jobs * otherShare,
			total: startupCpu + coordinator + jobs * (1 + otherShare),
		};
	};
	const rows = (run: SampleRun, slots: number) =>
		stageRows(run.profile, run.traced[slots]!);
	const stageProjection = (slots: number) =>
		Object.fromEntries(
			Object.keys(rows(runs[0]!, slots)).map((key) => {
				const pick = (run: SampleRun) =>
					rows(run, slots)[key as keyof ReturnType<typeof stageRows>];
				if (runs.some((run) => pick(run) === undefined)) return [key, null];
				return [key, round(at((run) => pick(run)!))];
			}),
		);
	return {
		method:
			"Job costs fitted per job on the one-slot traces of both samples (analysis against legacy instructions, emission against instructions and functions emitted), applied to every full-graph module and replayed through the driver's schedule at one and four slots, four-slot job costs inflated by the contention the 10% sample showed; startup, serial segments, link, publication, CPU outside jobs and RSS extrapolated linearly in legacy instructions through the two samples.",
		fullFeatures,
		coefficients: {
			analyze: { features: ANALYZE_FEATURES, ms: model.analyze },
			emit: { features: EMIT_FEATURES, ms: model.emit },
		},
		crossCheckOnePercentToTenPercent: crossCheck,
		fourSlotJobInflation: inflation,
		predicted: {
			cpuThroughRecordsMs: { 1: cpuThroughRecords(1), 4: cpuThroughRecords(4) },
			recordsMs: { 1: records1, 4: records4 },
			publicationMs: {
				1: records1 + recordsToPublished(1),
				4: records4 + recordsToPublished(4),
			},
			exitMs: {
				1: records1 + recordsToPublished(1) + publishedToExit(1),
				4: records4 + recordsToPublished(4) + publishedToExit(4),
			},
			schedule: { 1: schedule1, 4: schedule4 },
			criticalPathMs: schedule4.criticalPathMs,
			peakRssBytes: {
				1: at((run) => run.timed[1]!.maxRssBytes),
				4: at((run) => run.timed[4]!.maxRssBytes),
			},
			timedWallMs: {
				1: at((run) => run.timed[1]!.wallMs),
				4: at((run) => run.timed[4]!.wallMs),
			},
			timedCpuMs: {
				1: at((run) => run.timed[1]!.userMs + run.timed[1]!.systemMs),
				4: at((run) => run.timed[4]!.userMs + run.timed[4]!.systemMs),
			},
			emittedObjectBytes: at((run) => run.traced[1]!.emittedObjectBytes),
			productBytes: at((run) => run.traced[1]!.productBytes ?? 0),
			stageRowsMs: { 1: stageProjection(1), 4: stageProjection(4) },
			inProcessSerialMs: at((run) => run.profile.wallMs),
		},
	};
}

type Projection = ReturnType<typeof project>;

function summarizeRun(run: SampleRun) {
	return {
		fraction: run.fraction,
		label: run.label,
		seed: run.sample.seed,
		rate: run.sample.rate,
		functions: run.sample.functions.length,
		modules: run.sample.modules.length,
		legacyFeatures: sum(run.modules.map((module) => module.analyze)),
		fidelity: run.fidelity,
		program: {
			root: path.relative(repositoryRoot, run.program.root),
			files: run.program.files.length,
			sourceBytes: run.program.sourceBytes,
			sourceSha256: run.program.sourceSha256,
			depthGuard: run.program.depthGuard,
			roots: run.program.roots.length,
			estimatedDynamicOperations: run.program.estimatedDynamicOperations,
			scaffolding: run.program.scaffolding,
			dropped: run.program.dropped,
		},
		oracle: run.oracle,
		inProcessProfile: run.profile,
		timed: run.timed,
		traced: run.traced,
		stageRowsMs: {
			1: stageRows(run.profile, run.traced[1]!),
			4: stageRows(run.profile, run.traced[4]!),
		},
		jobs: run.observed.length,
		records: run.records,
	};
}

function manifest(phase: string, calibration: Calibration): RunManifest {
	return captureRunManifest(
		"forecast",
		{
			phase,
			seed: SEED,
			target,
			inputs: INPUTS,
			slots: SLOTS,
			slotArguments: Object.fromEntries(SLOTS.map((slots) => [slots, slotArgs(slots)])),
			calibration,
			budget: BUDGET,
			labels:
				"Node-hosted synthetic graph samples; one run per configuration under nice -n 15 on a shared machine; indicative",
		},
		{ pack },
	);
}

function latestProjection(): string {
	const files = existsSync(forecastResults)
		? readdirSync(forecastResults)
				.filter((file) => file.endsWith(".json"))
				.sort()
		: [];
	for (const file of files.reverse()) {
		const absolute = path.join(forecastResults, file);
		const data = JSON.parse(readFileSync(absolute, "utf8")) as {
			data: { phase?: string };
		};
		if (data.data.phase === "projection") return absolute;
	}
	throw new Error("no projection result; run --phase project first");
}

function verdicts(measured: SampleRun, projection: Projection) {
	const one = measured.traced[1]!;
	const four = measured.traced[4]!;
	const compare = (predicted: number, actual: number) => ({
		predicted: round(predicted),
		measured: round(actual),
		error: round(predicted / actual - 1, 3),
	});
	const p = projection.predicted;
	return {
		predictedVsMeasured: {
			cpuThroughRecordsMs4: compare(
				p.cpuThroughRecordsMs[4].total,
				four.cpuMs.throughRecords,
			),
			cpuThroughRecordsMs1: compare(
				p.cpuThroughRecordsMs[1].total,
				one.cpuMs.throughRecords,
			),
			recordsMs1: compare(p.recordsMs[1], one.marksMs.records),
			recordsMs4: compare(p.recordsMs[4], four.marksMs.records),
			publicationMs1: compare(p.publicationMs[1], one.marksMs.published),
			publicationMs4: compare(p.publicationMs[4], four.marksMs.published),
			criticalPathMs: compare(p.criticalPathMs, four.criticalChain.busyMs),
			peakRssBytes1: compare(p.peakRssBytes[1], measured.timed[1]!.maxRssBytes),
			peakRssBytes4: compare(p.peakRssBytes[4], measured.timed[4]!.maxRssBytes),
			timedWallMs1: compare(p.timedWallMs[1], measured.timed[1]!.wallMs),
			timedWallMs4: compare(p.timedWallMs[4], measured.timed[4]!.wallMs),
			emittedObjectBytes: compare(p.emittedObjectBytes, one.emittedObjectBytes),
			inProcessSerialMs: compare(p.inProcessSerialMs, measured.profile.wallMs),
		},
		budgets: {
			recordsAt4: {
				limitMs: BUDGET.recordsMs,
				measuredMs: round(four.marksMs.records),
				pass: four.marksMs.records <= BUDGET.recordsMs,
			},
			publicationAt4: {
				limitMs: BUDGET.publicationMs,
				measuredMs: round(four.marksMs.published),
				pass: four.marksMs.published <= BUDGET.publicationMs,
			},
			cpuThroughRecordsAt4: {
				limitMs: BUDGET.cpuThroughRecordsMs,
				measuredMs: round(four.cpuMs.throughRecords),
				pass: four.cpuMs.throughRecords <= BUDGET.cpuThroughRecordsMs,
			},
			recordsAt1: {
				limitMs: BUDGET.oneSlotRecordsMs,
				measuredMs: round(one.marksMs.records),
				pass: one.marksMs.records <= BUDGET.oneSlotRecordsMs,
			},
			speedupAt4: {
				limit: BUDGET.speedupAt4,
				value: round(one.marksMs.records / four.marksMs.records, 2),
				pass: one.marksMs.records / four.marksMs.records >= BUDGET.speedupAt4,
			},
			speedupAt4Publication: {
				limit: BUDGET.speedupAt4Publication,
				value: round(one.marksMs.published / four.marksMs.published, 2),
				pass:
					one.marksMs.published / four.marksMs.published >= BUDGET.speedupAt4Publication,
			},
			cpuRatioAt4: {
				limit: BUDGET.cpuRatioAt4,
				value: round(four.cpuMs.throughRecords / one.cpuMs.throughRecords, 2),
				pass: four.cpuMs.throughRecords / one.cpuMs.throughRecords <= BUDGET.cpuRatioAt4,
			},
			rssAt1: {
				limitBytes: BUDGET.rssOneSlotBytes,
				measuredBytes: measured.timed[1]!.maxRssBytes,
				pass: measured.timed[1]!.maxRssBytes <= BUDGET.rssOneSlotBytes,
			},
			rssAt4: {
				limitBytes: BUDGET.rssFourSlotsBytes,
				measuredBytes: measured.timed[4]!.maxRssBytes,
				pass: measured.timed[4]!.maxRssBytes <= BUDGET.rssFourSlotsBytes,
			},
			idleSlotMsAt4: {
				allowanceMs: 3000,
				measuredMs: round(four.idleSlotMsThroughRecords),
			},
		},
	};
}

/** Stages B1 budgets that the PoC does not have, so they stay unknown rather than zero. */
const UNKNOWN = [
	"interprocedural fact solving (the synthetic programs read no module constants, the only facts the PoC solves)",
	"inlining and entry selection",
	"property access, objects, strings and the runtime calls they need",
	"representation planning, GC roots and stack maps",
	"real GC metadata and safepoints",
	"register allocation (the PoC spills every operation)",
	"async functions and generators (emitted as plain functions)",
	"exceptions, cleanup and unwinding",
	"pack validation, layout, fixups and signing as separate stages (the PoC links with ld)",
	"the installed native CLI (all numbers are Node-hosted)",
];

const calibration = calibrate();
let projectionFile =
	values.projection === undefined ? undefined : path.resolve(values.projection);

if (PHASE === "pairs") {
	const rounds = Number(values.pairs);
	const pairsManifest = manifest("pairs", calibration);
	const directory = path.join(scratch, "pairs");
	rmSync(directory, { recursive: true, force: true });
	const sample = drawSample(graph, 1, SEED);
	const program = synthesize(graph, sample, path.join(directory, "program"), {
		calibration,
		inputs: INPUTS.length,
	});
	const expected = oracle(program.entry, INPUTS);
	const series: Record<number, Array<TimedBuild>> = { 1: [], 4: [] };
	for (let index = 0; index < rounds; index++) {
		for (const slots of index % 2 === 0 ? [1, 4] : [4, 1]) {
			const build = timedBuild(program, slots, expected);
			if (!build.outputMatchesNode)
				throw new Error(`pair ${index}: executable at ${slots} slots differs from Node`);
			series[slots]!.push(build);
		}
	}
	const wall = (slots: number) => series[slots]!.map((build) => build.wallMs);
	const cpu = (slots: number) =>
		series[slots]!.map((build) => build.userMs + build.systemMs);
	writeResult(pairsManifest, {
		phase: "pairs",
		program: { sourceSha256: program.sourceSha256, functions: sample.functions.length },
		series,
		wallFourMinusOne: pairedSummary(wall(1), wall(4)),
		cpuFourMinusOne: pairedSummary(cpu(1), cpu(4)),
		speedups: wall(1).map((value, index) => value / wall(4)[index]!),
	});
	rmSync(directory, { recursive: true, force: true });
	process.exit(0);
}

if (PHASE === "slots") {
	const rounds = Number(values.pairs);
	const arms = values.slots
		.split(",")
		.map((entry) =>
			entry === "auto"
				? { label: "auto", directoryId: 4, args: ["--workers", "auto"] }
				: { label: entry, directoryId: Number(entry), args: slotArgs(Number(entry)) },
		);
	const slotsManifest = manifest("slots", calibration);
	const directory = path.join(scratch, "slots");
	rmSync(directory, { recursive: true, force: true });
	const sample = drawSample(graph, 1, SEED);
	const program = synthesize(graph, sample, path.join(directory, "program"), {
		calibration,
		inputs: INPUTS.length,
	});
	const expected = oracle(program.entry, INPUTS);
	const samples: Array<{ round: number; arm: string; metrics: Metrics }> = [];
	const records: Record<string, BuildRecord> = {};
	for (let index = 0; index < rounds; index++) {
		for (let offset = 0; offset < arms.length; offset++) {
			const arm = arms[(index + offset) % arms.length]!;
			const trace = tracedBuild(program, arm.directoryId, [...arm.args, "--trace-brief"]);
			const output = path.join(directory, `traced-${arm.directoryId}`, "out", "app");
			if (!matchesOracle(output, expected).ok)
				throw new Error(
					`round ${index}: executable of arm ${arm.label} differs from Node`,
				);
			const metrics = traceMetrics(trace, resolvedCompileSlots(trace.details.schedule));
			samples.push({ round: index, arm: arm.label, metrics });
			if (index === 0) records[arm.label] = buildRecord(trace, { label: arm.label });
			process.stderr.write(
				`round ${index} arm ${arm.label}: records ${round(metrics.buildThroughRecordsMs)} ms, published ${round(metrics.buildThroughPublicationMs)} ms, CPU ${round(metrics.cpuMs.buildToRecords)} ms, busy ${JSON.stringify(Object.fromEntries(Object.entries(metrics.participantBusyMs).map(([key, value]) => [key, round(value)])))}\n`,
			);
		}
	}
	const series = (arm: string, pick: (metrics: Metrics) => number) =>
		samples
			.filter((entry) => entry.arm === arm)
			.sort((left, right) => left.round - right.round)
			.map((entry) => pick(entry.metrics));
	const median = (list: ReadonlyArray<number>) => {
		const sorted = [...list].sort((left, right) => left - right);
		const middle = sorted.length >> 1;
		return sorted.length % 2 === 1
			? sorted[middle]!
			: (sorted[middle - 1]! + sorted[middle]!) / 2;
	};
	const summary = (arm: string) => {
		const pick = (select: (metrics: Metrics) => number) =>
			round(median(series(arm, select)));
		return {
			throughRecordsMs: pick((m) => m.buildThroughRecordsMs),
			throughPublicationMs: pick((m) => m.buildThroughPublicationMs),
			cpuBuildToRecordsMs: pick((m) => m.cpuMs.buildToRecords),
			jobCpuMs: pick((m) => m.cpuMs.jobs),
			coordinatorExclusiveMs: pick((m) => m.cpuMs.coordinatorOverhead),
			otherThreadsCpuMs: pick((m) => m.cpuMs.otherThreads),
			idleSlotMsThroughRecords: pick((m) => m.idleSlotMsThroughRecords),
			serialBeforeFirstJobMs: pick((m) => m.serialBeforeFirstJobMs),
			serialAfterLastJobMs: pick((m) => m.serialAfterLastJobMs),
			largestJobMs: pick((m) => m.largestJobMs),
			criticalChainMs: pick((m) => m.criticalChain.busyMs),
			firstHelperReadyMs: pick((m) => m.firstHelperReadyMs ?? 0),
			coordinatorBusyMs: pick((m) => m.participantBusyMs[0] ?? 0),
			helperBusyMs: pick((m) =>
				Object.entries(m.participantBusyMs)
					.filter(([participant]) => participant !== "0")
					.reduce((total, [, busy]) => total + busy, 0),
			),
			jobs: pick((m) => m.jobs),
			peakRssBytes: pick((m) => m.traceMaxRssBytes),
		};
	};
	const reference = arms[0]!.label;
	const ratios = Object.fromEntries(
		arms.slice(1).map((arm) => {
			const ratio = (pick: (metrics: Metrics) => number, invert: boolean) => {
				const base = series(reference, pick);
				const other = series(arm.label, pick);
				return round(
					median(
						base.map((value, index) =>
							invert ? value / other[index]! : other[index]! / value,
						),
					),
					2,
				);
			};
			return [
				arm.label,
				{
					speedupThroughRecords: ratio((m) => m.buildThroughRecordsMs, true),
					speedupThroughPublication: ratio((m) => m.buildThroughPublicationMs, true),
					cpuRatio: ratio((m) => m.cpuMs.buildToRecords, false),
				},
			];
		}),
	);
	const summaries = Object.fromEntries(
		arms.map((arm) => [arm.label, summary(arm.label)]),
	);
	process.stderr.write(`${JSON.stringify({ summaries, ratios }, null, 1)}\n`);
	writeResult(slotsManifest, {
		phase: "slots",
		arms: arms.map(({ label, directoryId, args }) => ({
			label,
			slots: label === "auto" ? "auto" : directoryId,
			args,
		})),
		program: { sourceSha256: program.sourceSha256, functions: sample.functions.length },
		summaries,
		pairedAgainst: reference,
		ratios,
		records,
		samples: samples.map(({ round: index, arm, metrics }) => ({
			round: index,
			arm,
			metrics: { ...metrics, counters: undefined },
		})),
	});
	rmSync(directory, { recursive: true, force: true });
	process.exit(0);
}

if (PHASE !== "verify") {
	const projectManifest = manifest("projection", calibration);
	const provenance = checkProvenance();
	const runs = SAMPLES.map((fraction) => runSample(fraction, calibration));
	// The full graph's structure is known input; only its build is held back.
	const full = drawSample(graph, 1, SEED);
	const fullModules = moduleJobs(graph, full);
	const fullRoots = driverTree(graph, full).roots;
	const projection = project(runs, fullModules, fullRoots);
	if (values["dry-run"]) {
		process.stdout.write(
			`${JSON.stringify({ samples: runs.map(summarizeRun), projection }, null, "\t")}\n`,
		);
		process.exit(0);
	}
	projectionFile = writeResult(projectManifest, {
		phase: "projection",
		provenance,
		samples: runs.map(summarizeRun),
		projection,
		unknown: UNKNOWN,
	});
}

if (PHASE !== "project") {
	const file = projectionFile ?? latestProjection();
	const bytes = readFileSync(file);
	const projection = (
		JSON.parse(bytes.toString("utf8")) as { data: { projection: Projection } }
	).data.projection;
	const verifyManifest = manifest("verification", calibration);
	const measured = runSample(1, calibration);
	writeResult(verifyManifest, {
		phase: "verification",
		projectionFile: path.relative(repositoryRoot, file),
		projectionSha256: createHash("sha256").update(bytes).digest("hex"),
		full: summarizeRun(measured),
		...verdicts(measured, projection),
		unknown: UNKNOWN,
	});
}
