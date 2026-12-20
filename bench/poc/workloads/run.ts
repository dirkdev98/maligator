import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { recordedBuild } from "../build-record.ts";
import type { BuildRecord } from "../build-record.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";
import { editLeaf, leafConstants, writeGraph } from "../scaling/graph.ts";
import type { GeneratedGraph, GraphOptions, GraphVariant } from "../scaling/graph.ts";
import {
	median,
	oracle,
	resolvePack,
	round,
	scratchDirectory,
} from "../scaling/harness.ts";
import type { Expected, TraceDocument } from "../scaling/harness.ts";
import { growthRatio, judge, LIMITS, schedulingAllowanceMs } from "./criteria.ts";
import type { Verdict } from "./criteria.ts";

/**
 * The early workload checks: tiny, wide, skewed and cyclic programs judged against
 * the B1 and B4 budgets and the R10 locality requirement, before the optimizer grows.
 *
 * - tiny: the two-function fixture.
 * - wide: 256 private, non-inlined leaves over 32 modules, every leaf observable in
 *   the printed checksum; grown 4x and 16x to expose superlinear work against an
 *   empty program's fixed cost.
 * - skewed: the same leaf work in one function (`flat`), and in one dominant module.
 * - cyclic: the wide leaves in 32 modules whose imports form one cycle.
 *
 *   node bench/poc/workloads/run.ts [--rounds 5] [--growth-rounds 3] [--pack <pack.json>]
 *     [--dry-run]
 *
 * `--dry-run` prints the verdicts without writing a result.
 * Every build is a fresh CLI process, cold on a fresh store unless it checks a
 * restart, and every executable must print what Node prints. Arms alternate in
 * rotating order per round; ratios and differences are paired per round. Clocks run
 * from the CLI's process start, as B1 and B4 time the command, with the build-start
 * clock reported next to them. CPU is the process's, every thread, through native
 * records; on macOS each build also records retired instructions. On a shared
 * machine every number is indicative. Exits 1 when a criterion fails.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		rounds: { type: "string", default: "5" },
		"growth-rounds": { type: "string", default: "3" },
		"dry-run": { type: "boolean", default: false },
	},
});
const rounds = Number(values.rounds);
const growthRounds = Number(values["growth-rounds"]);
const pack = resolvePack(values.pack);
const INPUTS = [["7"], ["-3"], ["1.5"], ["123456"]];
const WIDE: GraphOptions = { leaves: 256, modules: 32, variant: "wide", terms: 4 };
const GROWTH = [1024, 4096] as const;

interface Arm {
	readonly label: string;
	readonly args: ReadonlyArray<string>;
}

const ARMS = {
	inProcess: { label: "1", args: ["--workers", "0"] },
	four: { label: "4", args: ["--workers", "3", "--coordinator-compiles"] },
	auto: { label: "auto", args: ["--workers", "auto"] },
	twoHelpers: { label: "2 helpers", args: ["--workers", "2"] },
} as const satisfies Record<string, Arm>;

interface Program {
	readonly name: string;
	readonly entry: string;
	readonly graph?: GeneratedGraph;
	readonly options?: GraphOptions;
	readonly expected: ReadonlyArray<Expected>;
	readonly sourceBytes: number;
	readonly sourceSha256: string;
}

function sourceDigest(root: string, files: ReadonlyArray<string>): string {
	const hash = createHash("sha256");
	for (const file of [...files].sort())
		hash
			.update(`${file}\0`)
			.update(readFileSync(path.join(root, file)))
			.update("\0");
	return hash.digest("hex");
}

function graphProgram(name: string, options: GraphOptions): Program {
	const graph = writeGraph(path.join(scratch, name, "source"), options);
	return {
		name,
		entry: graph.entry,
		graph,
		options,
		expected: oracle(graph.entry, INPUTS),
		sourceBytes: graph.sourceBytes,
		sourceSha256: sourceDigest(graph.root, graph.files),
	};
}

function fileProgram(name: string, files: Readonly<Record<string, string>>): Program {
	const root = path.join(scratch, name, "source");
	mkdirSync(root, { recursive: true });
	for (const [file, text] of Object.entries(files))
		writeFileSync(path.join(root, file), text);
	const entry = path.join(root, "main.js");
	return {
		name,
		entry,
		expected: oracle(entry, INPUTS),
		sourceBytes: Object.values(files).reduce(
			(total, text) => total + Buffer.byteLength(text),
			0,
		),
		sourceSha256: sourceDigest(root, Object.keys(files)),
	};
}

function fixtureFiles(fixture: string): Record<string, string> {
	const root = path.join(repositoryRoot, "bench/poc/fixtures", fixture);
	return Object.fromEntries(
		readdirSync(root).map((file) => [file, readFileSync(path.join(root, file), "utf8")]),
	);
}

function metrics(record: BuildRecord) {
	const inlineCpuMs = record.jobs
		.filter((job) => job.participant === 0)
		.reduce((total, job) => total + (job.cpuMs ?? 0), 0);
	return {
		wallMs: record.clocks.wallMs!,
		recordsMs: record.clocks.recordsMs!,
		publishedMs: record.clocks.publishedMs!,
		buildToRecordsMs: record.clocks.recordsMs! - record.clocks.buildStartMs,
		cpuThroughRecordsMs: record.cpu.throughRecordsMs!,
		cpuBuildToRecordsMs: record.cpu.buildToRecordsMs!,
		cpuTotalMs: record.cpu.totalMs,
		coordinatorExclusiveMs: record.cpu.coordinatorBuildToRecordsMs! - inlineCpuMs,
		...(record.cpu.instructionsRetired === undefined
			? {}
			: { instructionsRetired: record.cpu.instructionsRetired }),
		peakRssBytes: record.memory.peakRssBytes,
		peakHeapUsedBytes: record.memory.peakHeapUsedBytes ?? 0,
		jobs: record.jobs.length,
		helpers: record.counters.workerLaunches ?? 0,
		criticalPathMs: record.criticalPath.busyMs,
	};
}

type Metrics = ReturnType<typeof metrics>;

interface Built {
	readonly trace: TraceDocument;
	readonly record: BuildRecord;
	readonly metrics: Metrics;
}

interface Target {
	readonly store: string;
	readonly output: string;
}

function target(program: Program, name: string): Target {
	return {
		store: path.join(scratch, program.name, name, "store"),
		output: path.join(scratch, program.name, name, "out", "app"),
	};
}

/** One build in a new CLI process; `cold` empties the store first. */
function build(
	program: Program,
	label: string,
	arm: Arm,
	where: Target,
	options: { cold: boolean; families?: boolean; transport?: boolean },
): Built {
	if (options.cold) rmSync(where.store, { recursive: true, force: true });
	const { trace, record } = recordedBuild({
		label,
		entry: program.entry,
		output: where.output,
		store: where.store,
		pack,
		traceFile: path.join(scratch, "trace.json"),
		args: [...(options.transport ? ["--trace-transport"] : []), ...arm.args],
		expected: program.expected,
		...(options.families ? { families: true } : {}),
	});
	return { trace, record, metrics: metrics(record) };
}

interface Series {
	readonly program: Program;
	readonly samples: ReadonlyArray<{ round: number; arm: string; metrics: Metrics }>;
	/** The first round's build of every arm, kept whole. */
	readonly records: Readonly<Record<string, BuildRecord>>;
}

function series(program: Program, arms: ReadonlyArray<Arm>, count: number): Series {
	const samples: Array<{ round: number; arm: string; metrics: Metrics }> = [];
	const records: Record<string, BuildRecord> = {};
	for (let index = 0; index < count; index++) {
		for (let offset = 0; offset < arms.length; offset++) {
			const arm = arms[(index + offset) % arms.length]!;
			const built = build(
				program,
				`${program.name}/${arm.label}#${index}`,
				arm,
				target(program, `cold-${arm.label}`),
				{ cold: true },
			);
			samples.push({ round: index, arm: arm.label, metrics: built.metrics });
			if (index === 0) records[arm.label] = built.record;
		}
	}
	process.stderr.write(`${program.name}: ${samples.length} cold builds\n`);
	return { program, samples, records };
}

/** One metric of one arm, in round order, so two arms pair by round. */
function column(
	result: Series,
	arm: Arm,
	pick: (metrics: Metrics) => number,
): Array<number> {
	return result.samples
		.filter((sample) => sample.arm === arm.label)
		.sort((left, right) => left.round - right.round)
		.map((sample) => pick(sample.metrics));
}

function pairedRatio(
	result: Series,
	numerator: Arm,
	denominator: Arm,
	pick: (metrics: Metrics) => number,
): number {
	const top = column(result, numerator, pick);
	const bottom = column(result, denominator, pick);
	return median(top.map((value, index) => value / bottom[index]!));
}

function summaries(result: Series) {
	const arms = [...new Set(result.samples.map((sample) => sample.arm))];
	return Object.fromEntries(
		arms.map((arm) => {
			const metricsOf = result.samples
				.filter((sample) => sample.arm === arm)
				.map((sample) => sample.metrics);
			const keys = Object.keys(metricsOf[0]!) as Array<keyof Metrics>;
			return [
				arm,
				Object.fromEntries(
					keys.map((key) => [
						key,
						round(median(metricsOf.map((entry) => Number(entry[key] ?? Number.NaN))), 2),
					]),
				),
			];
		}),
	);
}

/** B4: what the default policy adds over in-process execution, through records. */
function schedulingVerdict(workload: string, result: Series, source: string): Verdict {
	const inProcess = column(result, ARMS.inProcess, (m) => m.recordsMs);
	const automatic = column(result, ARMS.auto, (m) => m.recordsMs);
	const paired = pairedSummary(inProcess, automatic);
	const allowance = schedulingAllowanceMs(median(inProcess));
	return judge(
		{
			workload,
			id: "default-scheduling-overhead",
			source,
			rule: "default scheduling adds at most 5% or 2 ms, whichever is larger, over in-process execution, through records",
			limit: round(allowance, 2),
			bound: "max",
			unit: "ms",
		},
		round(paired.medianDelta, 2),
		{
			inProcessMs: round(median(inProcess), 2),
			automaticMs: round(median(automatic), 2),
			interval95: [round(paired.low, 2), round(paired.high, 2)],
			pairs: paired.pairs,
			buildStartDeltaMs: round(
				median(column(result, ARMS.auto, (m) => m.buildToRecordsMs)) -
					median(column(result, ARMS.inProcess, (m) => m.buildToRecordsMs)),
				2,
			),
			...(result.samples[0]?.metrics.instructionsRetired === undefined
				? {}
				: {
						instructionsDelta: pairedSummary(
							column(result, ARMS.inProcess, (m) => m.instructionsRetired!),
							column(result, ARMS.auto, (m) => m.instructionsRetired!),
						).medianDelta,
					}),
		},
	);
}

/** B4 speedup and CPU at four slots against one, paired per round. */
function slotVerdicts(workload: string, result: Series, speedupLimit?: number) {
	const verdicts: Array<Verdict> = [];
	if (speedupLimit !== undefined)
		verdicts.push(
			judge(
				{
					workload,
					id: "speedup-at-4",
					source: "B4",
					rule: "four slots against one, command start through records",
					limit: speedupLimit,
					bound: "min",
					unit: "x",
				},
				round(
					pairedRatio(result, ARMS.inProcess, ARMS.four, (m) => m.recordsMs),
					2,
				),
				{
					fromBuildStart: round(
						pairedRatio(result, ARMS.inProcess, ARMS.four, (m) => m.buildToRecordsMs),
						2,
					),
				},
			),
		);
	verdicts.push(
		judge(
			{
				workload,
				id: "cpu-at-4",
				source: "B4",
				rule: "process CPU through records at four slots against one",
				limit: LIMITS.cpuRatioAt4,
				bound: "max",
				unit: "x",
			},
			round(
				pairedRatio(result, ARMS.four, ARMS.inProcess, (m) => m.cpuThroughRecordsMs),
				2,
			),
			{
				fromBuildStart: round(
					pairedRatio(result, ARMS.four, ARMS.inProcess, (m) => m.cpuBuildToRecordsMs),
					2,
				),
				...(result.samples[0]?.metrics.instructionsRetired === undefined
					? {}
					: {
							instructions: round(
								pairedRatio(
									result,
									ARMS.four,
									ARMS.inProcess,
									(m) => m.instructionsRetired ?? Number.NaN,
								),
								2,
							),
						}),
			},
		),
		judge(
			{
				workload,
				id: "coordinator-at-4",
				source: "B4",
				rule: "exclusive coordinator CPU at four slots, build start through records",
				limit: LIMITS.coordinatorMs,
				bound: "max",
				unit: "ms",
			},
			round(median(column(result, ARMS.four, (m) => m.coordinatorExclusiveMs)), 2),
		),
	);
	return verdicts;
}

/**
 * R10 on one graph: an unchanged restart, then one private leaf's constant changed
 * without touching its interface. Default scheduling, one store, fresh processes.
 */
function locality(program: Program) {
	const where = target(program, "locality");
	const cold = build(program, `${program.name} restart cold`, ARMS.auto, where, {
		cold: true,
	});
	const unchanged = build(program, `${program.name} unchanged`, ARMS.auto, where, {
		cold: false,
	});
	const graph = program.graph!;
	const leaf = graph.leaves[Math.floor(graph.leaves.length / 2)]!;
	const constants = leafConstants(program.options!, leaf);
	constants[0]! += 8;
	const before = editLeaf(graph, leaf, constants);
	try {
		const edited: Program = { ...program, expected: oracle(program.entry, INPUTS) };
		const edit = build(edited, `${program.name} leaf edit`, ARMS.auto, where, {
			cold: false,
		});
		return {
			leaf,
			cold: cold.record,
			unchanged: unchanged.record,
			edit: edit.record,
			checksums: {
				before: program.expected[0]!.stdout,
				after: edited.expected[0]!.stdout,
			},
		};
	} finally {
		writeFileSync(path.join(graph.root, leaf.file), before);
	}
}

function localityVerdicts(workload: string, result: ReturnType<typeof locality>) {
	const work = (record: BuildRecord) => ({
		mode: record.mode,
		jobs: record.counters.jobs,
		workerLaunches: record.counters.workerLaunches,
		bodyOpens: record.counters.bodyOpens,
		emissions: record.counters.emissions,
		linkJobs: record.counters.linkJobs,
	});
	const unchanged = work(result.unchanged);
	const edit = result.edit.counters;
	return [
		judge(
			{
				workload,
				id: "unchanged-restart-work",
				source: "R10",
				rule: "an unchanged restart runs no compile job, helper, body open, emission or link",
				limit: 0,
				bound: "max",
				unit: "count",
			},
			unchanged.jobs! +
				unchanged.workerLaunches! +
				unchanged.bodyOpens! +
				unchanged.emissions! +
				unchanged.linkJobs!,
			unchanged,
		),
		judge(
			{
				workload,
				id: "leaf-edit-families",
				source: "R10",
				rule: "a private leaf edit with an unchanged interface emits exactly one native family",
				limit: 1,
				bound: "equal",
				unit: "families",
			},
			edit.emissions!,
			{
				leaf: result.leaf,
				lowerings: edit.lowerings,
				objectsChanged: edit.objectsChanged,
				checksumChanged: result.checksums.before !== result.checksums.after,
			},
		),
		judge(
			{
				workload,
				id: "leaf-edit-body-loads",
				source: "R10",
				rule: "the edit loads no unrelated function body",
				limit: 1,
				bound: "equal",
				unit: "bodies",
			},
			edit.bodyLoads!,
		),
		judge(
			{
				workload,
				id: "leaf-edit-graph-walk",
				source: "R10",
				rule: "the edit walks no module outside the changed one",
				limit: 0,
				bound: "max",
				unit: "modules",
			},
			edit.moduleVisits!,
			{ modulesReopened: edit.modulesReopened, familyVisits: edit.familyVisits },
		),
	];
}

function growthVerdicts(
	sizes: ReadonlyArray<{ leaves: number; result: Series }>,
	empty: Series,
) {
	const verdicts: Array<Verdict> = [];
	for (const arm of [ARMS.inProcess, ARMS.four]) {
		for (let index = 1; index < sizes.length; index++) {
			const small = sizes[index - 1]!;
			const large = sizes[index]!;
			const at = (result: Series, pick: (metrics: Metrics) => number) =>
				median(column(result, arm, pick));
			for (const [id, pick, unit] of [
				["cpu", (m: Metrics) => m.cpuThroughRecordsMs, "process CPU through records"],
				["peak-rss", (m: Metrics) => m.peakRssBytes, "peak resident bytes"],
			] as const) {
				const detail = {
					small: round(at(small.result, pick), 1),
					large: round(at(large.result, pick), 1),
					empty: round(at(empty, pick), 1),
				};
				verdicts.push(
					judge(
						{
							workload: "wide growth",
							id: `${id}-${small.leaves}-to-${large.leaves}-at-${arm.label}`,
							source: "B4",
							rule: `4x independent leaves cost at most 5x ${unit} after the empty program, ${arm.label} slot(s)`,
							limit: LIMITS.growthFactor,
							bound: "max",
							unit: "x",
						},
						round(growthRatio(detail.small, detail.large, detail.empty), 2),
						detail,
					),
				);
			}
		}
	}
	return verdicts;
}

const manifest = captureRunManifest(
	"workloads",
	{
		rounds,
		growthRounds,
		inputs: INPUTS,
		wide: WIDE,
		growth: GROWTH,
		arms: ARMS,
		limits: LIMITS,
	},
	{ pack },
);
const scratch = scratchDirectory("workloads");
const verdicts: Array<Verdict> = [];
const workloads: Record<string, unknown> = {};
try {
	// Prime Node's compile cache, as any earlier CLI run would, so round 0 is not special.
	{
		const prime = graphProgram("prime", { ...WIDE, leaves: 64, modules: 8 });
		build(prime, "prime", ARMS.four, target(prime, "prime"), { cold: true });
	}

	const tinyProgram = fileProgram("tiny", fixtureFiles("two-function"));
	const tiny = series(tinyProgram, [ARMS.inProcess, ARMS.auto], Math.max(rounds, 7));
	const contribution = build(
		tinyProgram,
		"tiny/2 helpers",
		ARMS.twoHelpers,
		target(tinyProgram, "helpers"),
		{ cold: true, families: true },
	);
	const tinyHelpers = new Set(
		contribution.trace.families
			.filter((family) => family.action === "emitted" && (family.worker ?? 0) !== 0)
			.map((family) => family.worker),
	);
	const automatic = (pick: (m: Metrics) => number) =>
		median(column(tiny, ARMS.auto, pick));
	verdicts.push(
		judge(
			{
				workload: "tiny",
				id: "through-records",
				source: "B1",
				rule: "two functions, normal dispatch, command start through native records",
				limit: LIMITS.tinyThroughRecordsMs,
				bound: "max",
				unit: "ms",
			},
			round(
				automatic((m) => m.recordsMs),
				2,
			),
			{
				fromBuildStart: round(
					automatic((m) => m.buildToRecordsMs),
					2,
				),
			},
		),
		judge(
			{
				workload: "tiny",
				id: "through-publication",
				source: "B1",
				rule: "two functions, normal dispatch, command start through publication",
				limit: LIMITS.tinyThroughPublicationMs,
				bound: "max",
				unit: "ms",
			},
			round(
				automatic((m) => m.publishedMs),
				2,
			),
			{
				spawnToExit: round(
					automatic((m) => m.wallMs),
					2,
				),
			},
		),
		schedulingVerdict("tiny", tiny, "B4"),
		judge(
			{
				workload: "tiny",
				id: "forced-helpers-contribute",
				source: "R08",
				rule: "with two forced helpers, both emit a family the executable runs",
				limit: 2,
				bound: "min",
				unit: "helpers",
			},
			tinyHelpers.size,
		),
	);
	workloads.tiny = {
		program: describe(tinyProgram),
		summaries: summaries(tiny),
		records: { ...tiny.records, "2 helpers": contribution.record },
		samples: tiny.samples,
	};

	const wideProgram = graphProgram(`wide-${WIDE.leaves}`, WIDE);
	const wide = series(wideProgram, [ARMS.inProcess, ARMS.four, ARMS.auto], rounds);
	const transport = build(
		wideProgram,
		"wide/4 transport",
		ARMS.four,
		target(wideProgram, "transport"),
		{
			cold: true,
			transport: true,
		},
	);
	const copiedMs = transport.trace.jobs.reduce(
		(total, job) => total + (job.postMs ?? 0) + (job.codecMs ?? 0),
		0,
	);
	const helperOutput = build(
		wideProgram,
		"wide/4 families",
		ARMS.four,
		target(wideProgram, "families"),
		{
			cold: true,
			families: true,
		},
	);
	const helperFamilies = helperOutput.trace.families.filter(
		(family) => family.action === "emitted" && (family.worker ?? 0) !== 0,
	);
	const wideLocality = locality(wideProgram);
	verdicts.push(
		...slotVerdicts("wide", wide, LIMITS.wideSpeedupAt4),
		judge(
			{
				workload: "wide",
				id: "transport-at-4",
				source: "B4",
				rule: "posting and structured-clone codec CPU as a share of compiler CPU at four slots",
				limit: LIMITS.transportShare,
				bound: "max",
				unit: "share",
			},
			round(copiedMs / transport.metrics.cpuThroughRecordsMs, 4),
			{
				copiedMs: round(copiedMs, 2),
				requestBytes: transport.record.bytes.jobRequests,
				replyBytes: transport.record.bytes.jobReplies,
			},
		),
		judge(
			{
				workload: "wide",
				id: "helper-output",
				source: "budgets",
				rule: "helpers emit families the four-slot executable runs",
				limit: 1,
				bound: "min",
				unit: "families",
			},
			helperFamilies.length,
			{
				helpers: new Set(helperFamilies.map((family) => family.worker)).size,
				families: helperOutput.trace.families.length,
			},
		),
		...localityVerdicts("wide", wideLocality),
	);
	workloads.wide = {
		program: describe(wideProgram),
		summaries: summaries(wide),
		records: {
			...wide.records,
			transport: transport.record,
			families: helperOutput.record,
		},
		locality: wideLocality,
		samples: wide.samples,
	};

	const emptyProgram = fileProgram("empty", {
		"package.json": '{ "type": "module" }\n',
		"main.js": "const n = Number(process.argv[2]);\nconsole.log(n);\n",
	});
	const empty = series(emptyProgram, [ARMS.inProcess, ARMS.four], growthRounds);
	const grown = GROWTH.map((leaves) => {
		const program = graphProgram(`wide-${leaves}`, { ...WIDE, leaves });
		const result = series(program, [ARMS.inProcess, ARMS.four], growthRounds);
		const restart = locality(program);
		verdicts.push(...localityVerdicts(`wide ${leaves}`, restart));
		return { leaves, program, result, restart };
	});
	verdicts.push(
		...growthVerdicts(
			[
				{ leaves: WIDE.leaves, result: wide },
				...grown.map(({ leaves, result }) => ({ leaves, result })),
			],
			empty,
		),
	);
	workloads.growth = {
		empty: {
			program: describe(emptyProgram),
			summaries: summaries(empty),
			records: empty.records,
			samples: empty.samples,
		},
		sizes: grown.map(({ leaves, program, result, restart }) => ({
			leaves,
			program: describe(program),
			summaries: summaries(result),
			records: result.records,
			locality: restart,
			samples: result.samples,
		})),
	};

	const skewed: Record<string, unknown> = {};
	for (const variant of [
		"flat",
		"dominant",
	] as const satisfies ReadonlyArray<GraphVariant>) {
		const program = graphProgram(`${variant}-${WIDE.leaves}`, { ...WIDE, variant });
		const result = series(program, [ARMS.inProcess, ARMS.auto], rounds);
		verdicts.push(schedulingVerdict(`skewed ${variant}`, result, "B4"));
		skewed[variant] = {
			program: describe(program),
			summaries: summaries(result),
			records: result.records,
			samples: result.samples,
		};
	}
	workloads.skewed = skewed;

	const cycleProgram = graphProgram(`cycle-${WIDE.leaves}`, {
		...WIDE,
		variant: "cycle",
	});
	const cycle = series(cycleProgram, [ARMS.inProcess, ARMS.four, ARMS.auto], rounds);
	const cycleLocality = locality(cycleProgram);
	verdicts.push(
		// A cycle serializes discovery, so it is held to the skewed program's rule.
		schedulingVerdict("cyclic", cycle, "B4, as skewed"),
		...slotVerdicts("cyclic", cycle),
		...localityVerdicts("cyclic", cycleLocality),
	);
	workloads.cyclic = {
		program: describe(cycleProgram),
		summaries: summaries(cycle),
		records: cycle.records,
		locality: cycleLocality,
		samples: cycle.samples,
	};
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

const failed = verdicts.filter((verdict) => !verdict.pass);
const data = {
	evidence: "indicative: one shared laptop, other agents active, nice -n 15",
	passed: verdicts.length - failed.length,
	failed: failed.length,
	verdicts,
	workloads,
};
if (values["dry-run"]) process.stdout.write("dry run: no result written\n");
else writeResult(manifest, data);
report(verdicts);
if (failed.length > 0) process.exitCode = 1;

function describe(program: Program) {
	return {
		name: program.name,
		...(program.options === undefined ? {} : { options: program.options }),
		sourceBytes: program.sourceBytes,
		sourceSha256: program.sourceSha256,
		checksum: program.expected[0]!.stdout.trim(),
	};
}

function report(list: ReadonlyArray<Verdict>) {
	const passed = list.filter((verdict) => verdict.pass).length;
	const symbol = { max: "<=", min: ">=", equal: "==" } as const;
	const lines = list.map(
		(verdict) =>
			`${verdict.pass ? "pass" : "FAIL"}  ${verdict.workload.padEnd(13)} ${verdict.id.padEnd(30)} ${String(verdict.value).padStart(10)} ${symbol[verdict.bound]} ${verdict.limit} ${verdict.unit} (${verdict.source})`,
	);
	process.stdout.write(`${lines.join("\n")}\n${passed}/${list.length} passed\n`);
}
