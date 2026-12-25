import { cpSync, rmSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { JobSpan } from "../../../src/driver/trace.ts";
import { buildRecord } from "../build-record.ts";
import type { BuildRecord } from "../build-record.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";
import { checkDeterminism } from "./determinism.ts";
import { DEFAULT_GRAPH, parseGraphVariant, writeGraph } from "./graph.ts";
import type { GeneratedGraph, GraphVariant } from "./graph.ts";
import {
	cliBuild,
	cpuMs,
	matchesOracle,
	median,
	numberList,
	oracle,
	requireBuild,
	resolvePack,
	round,
	scratchDirectory,
} from "./harness.ts";
import type { Expected, TraceDocument } from "./harness.ts";
import { probeTransfer } from "./transfer.ts";
import { warmScaling } from "./warm.ts";

/**
 * PoC section 3: does useful work scale? Cold CLI builds of generated graphs with
 * 1 to 8 CPU slots, the coordinator counted as one. `N` runs N-1 helper threads
 * with the coordinator also compiling; `Nd` keeps the coordinator to coordination;
 * `auto` is the default policy. Every round runs each arm once, in rotating order,
 * on a fresh store, and every executable must print what Node prints.
 *
 *   node bench/poc/scaling/run.ts [--sizes 256,1024,4096] [--variants wide,dominant,cycle]
 *     [--slots 1,2,4,8] [--dedicated] [--no-auto] [--terms 8] [--repeats 3] [--pairs 0]
 *     [--transport] [--transfer] [--warm <builds>] [--determinism] [--no-tiny]
 *     [--pack <pack.json>]
 *
 * `--transport` adds one untimed build per arm that measures message sizes and
 * clone cost; `--transfer` compares handles with complete bodies (transfer.ts);
 * `--warm` adds steady-state full rebuilds in a warm session per slot count (warm.ts).
 *
 * Times are taken on a shared laptop and are indicative.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		sizes: { type: "string", default: "256,1024,4096" },
		variants: { type: "string", default: "wide,dominant,cycle" },
		slots: { type: "string", default: "1,2,4,8" },
		dedicated: { type: "boolean", default: false },
		"no-auto": { type: "boolean", default: false },
		terms: { type: "string", default: String(DEFAULT_GRAPH.terms) },
		modules: { type: "string", default: String(DEFAULT_GRAPH.modules) },
		repeats: { type: "string", default: "3" },
		pairs: { type: "string", default: "0" },
		transport: { type: "boolean", default: false },
		transfer: { type: "boolean", default: false },
		warm: { type: "string", default: "0" },
		determinism: { type: "boolean", default: false },
		"no-tiny": { type: "boolean", default: false },
	},
});

const INPUTS = [["7"], ["-3"], ["1.5"], ["123456"]];
/** Section 3 acceptance at four slots, and the overhead small or skewed programs may add. */
const THRESHOLDS = {
	speedupAt4: 2.8,
	cpuRatioAt4: 1.15,
	coordinatorMs: 200,
	transportShare: 0.05,
	tinyFraction: 0.05,
	tinyMs: 2,
};

interface Arm {
	readonly label: string;
	readonly args: ReadonlyArray<string>;
}

function arms(): Array<Arm> {
	const list: Array<Arm> = [];
	for (const slots of numberList(values.slots)) {
		if (slots === 1) {
			list.push({ label: "1", args: ["--workers", "0"] });
			continue;
		}
		list.push({
			label: String(slots),
			args: ["--workers", String(slots - 1), "--coordinator-compiles"],
		});
		if (values.dedicated)
			list.push({ label: `${slots}d`, args: ["--workers", String(slots - 1)] });
	}
	if (!values["no-auto"]) list.push({ label: "auto", args: ["--workers", "auto"] });
	return list;
}

/** Everything one cold build says about where its time went. */
function buildMetrics(trace: TraceDocument, wallMs: number) {
	const { timings, jobs } = trace;
	const buildStart = timings.buildStart!;
	const records = timings.records!;
	const busy = (job: JobSpan) => job.finishedMs! - job.startedMs!;
	const inline = jobs.filter((job) => job.participant === 0);
	const helperJobs = jobs.filter((job) => job.participant !== 0);
	const sum = (list: ReadonlyArray<JobSpan>, pick: (job: JobSpan) => number) =>
		list.reduce((total, job) => total + pick(job), 0);
	const firstStart = Math.min(...jobs.map((job) => job.startedMs!));
	const lastFinish = Math.max(...jobs.map((job) => job.finishedMs!));
	const inlineCpuMs = sum(inline, (job) => job.cpuUs!) / 1000;
	const launched = trace.workerThreads.filter((worker) => !worker.reused);
	const firstJobOf = (threadId: number) =>
		Math.min(
			...helperJobs
				.filter((job) => job.threadId === threadId)
				.map((job) => job.startedMs!),
		);
	const transport = jobs.some((job) => job.requestBytes !== undefined);
	return {
		wallMs,
		recordsMs: records,
		recordsFromBuildMs: records - buildStart,
		publishedMs: timings.published!,
		cpuThroughRecordsMs: cpuMs(trace.cpu.records),
		/** Process CPU from build start to records: what the build did, without Node startup and loading. */
		cpuBuildToRecordsMs: cpuMs(trace.cpu.records) - cpuMs(trace.cpu.buildStart),
		cpuTotalMs: (trace.resources.userCPUTime + trace.resources.systemCPUTime) / 1000,
		jobCpuMs: sum(jobs, (job) => job.cpuUs!) / 1000,
		inlineJobCpuMs: inlineCpuMs,
		/** Coordinator thread CPU through records that ran no job: loading, discovery, bookkeeping, posting. */
		coordinatorOverheadMs: cpuMs(trace.coordinatorCpu.records) - inlineCpuMs,
		helpers: launched.length,
		helperStartupMs: Math.max(
			0,
			...launched.map((worker) => worker.readyMs! - worker.startMs),
		),
		helperFirstJobMs: Math.max(
			0,
			...launched.map((worker) => firstJobOf(worker.threadId) - buildStart),
		),
		jobs: jobs.length,
		inlineJobs: inline.length,
		queueWaitMs: sum(jobs, (job) => job.dispatchedMs! - job.readyMs),
		dispatchToStartMs: sum(helperJobs, (job) => job.startedMs! - job.dispatchedMs!),
		replyToReceiptMs: sum(helperJobs, (job) => job.receivedMs! - job.finishedMs!),
		busyMs: sum(jobs, busy),
		/** Mean number of participants doing job work between the first job start and the last finish. */
		overlap: sum(jobs, busy) / (lastFinish - firstStart),
		criticalChain: criticalChain(jobs),
		postMs: sum(helperJobs, (job) => job.postMs ?? 0),
		...(transport
			? {
					requestBytes: sum(jobs, (job) => job.requestBytes ?? 0),
					replyBytes: sum(jobs, (job) => job.replyBytes ?? 0),
					codecMs: sum(jobs, (job) => job.codecMs ?? 0),
				}
			: {}),
		peakRssMb: trace.resources.maxRSS / 1024,
		counters: trace.counters,
	};
}

type Metrics = ReturnType<typeof buildMetrics>;

/** The dependency chain with the most job work: each job waits for its parent's reply. */
function criticalChain(jobs: ReadonlyArray<JobSpan>) {
	const byJob = new Map(jobs.map((job) => [job.job, job]));
	const memo = new Map<number, { jobs: number; busyMs: number }>();
	const chainOf = (job: JobSpan): { jobs: number; busyMs: number } => {
		const known = memo.get(job.job);
		if (known) return known;
		const parent = job.parent === undefined ? undefined : byJob.get(job.parent);
		const above = parent ? chainOf(parent) : { jobs: 0, busyMs: 0 };
		const chain = {
			jobs: above.jobs + 1,
			busyMs: above.busyMs + job.finishedMs! - job.startedMs!,
		};
		memo.set(job.job, chain);
		return chain;
	};
	let longest = { jobs: 0, busyMs: 0 };
	for (const job of jobs) {
		const chain = chainOf(job);
		if (chain.busyMs > longest.busyMs) longest = chain;
	}
	return longest;
}

interface Sample {
	readonly round: number;
	readonly arm: string;
	readonly metrics: Metrics;
}

function medians(samples: ReadonlyArray<Sample>) {
	const pick = (select: (metrics: Metrics) => number) =>
		round(median(samples.map((sample) => select(sample.metrics))));
	return {
		builds: samples.length,
		wallMs: pick((m) => m.wallMs),
		recordsMs: pick((m) => m.recordsMs),
		recordsFromBuildMs: pick((m) => m.recordsFromBuildMs),
		publishedMs: pick((m) => m.publishedMs),
		cpuThroughRecordsMs: pick((m) => m.cpuThroughRecordsMs),
		cpuBuildToRecordsMs: pick((m) => m.cpuBuildToRecordsMs),
		cpuTotalMs: pick((m) => m.cpuTotalMs),
		jobCpuMs: pick((m) => m.jobCpuMs),
		coordinatorOverheadMs: pick((m) => m.coordinatorOverheadMs),
		helpers: pick((m) => m.helpers),
		helperStartupMs: pick((m) => m.helperStartupMs),
		helperFirstJobMs: pick((m) => m.helperFirstJobMs),
		queueWaitMs: pick((m) => m.queueWaitMs),
		dispatchToStartMs: pick((m) => m.dispatchToStartMs),
		replyToReceiptMs: pick((m) => m.replyToReceiptMs),
		overlap: round(median(samples.map((sample) => sample.metrics.overlap)), 2),
		criticalChainMs: pick((m) => m.criticalChain.busyMs),
		criticalChainJobs: pick((m) => m.criticalChain.jobs),
		postMs: pick((m) => m.postMs),
		peakRssMb: pick((m) => m.peakRssMb),
	};
}

interface Workload {
	readonly variant: GraphVariant;
	readonly leaves: number;
	readonly graph: GeneratedGraph;
	readonly expected: ReadonlyArray<Expected>;
}

/** The first build of every workload and arm, kept whole; later builds keep metrics. */
const firstRecords = new Map<string, BuildRecord>();

function recordsOf(
	workload: Pick<Workload, "variant" | "leaves">,
	arms: ReadonlyArray<Arm>,
) {
	return Object.fromEntries(
		arms.map((arm) => [
			arm.label,
			firstRecords.get(`${workload.variant}-${workload.leaves}/${arm.label}`),
		]),
	);
}

function runBuild(
	workload: Workload,
	arm: Arm,
	scratch: string,
	extra: ReadonlyArray<string> = [],
) {
	const label = `${workload.variant}-${workload.leaves}/${arm.label}`;
	const store = path.join(scratch, "store");
	rmSync(store, { recursive: true, force: true });
	const output = path.join(scratch, "out", "app");
	const build = cliBuild({
		entry: workload.graph.entry,
		output,
		store,
		pack,
		traceFile: path.join(scratch, "trace.json"),
		args: [...arm.args, "--trace-brief", ...extra],
	});
	const trace = requireBuild(label, build);
	const check = matchesOracle(output, workload.expected);
	if (!check.ok)
		throw new Error(
			`${label}: executable differs from Node: ${JSON.stringify(check.mismatches)}`,
		);
	if (!firstRecords.has(label))
		firstRecords.set(label, buildRecord(trace, { label, wallMs: build.wallMs }));
	return buildMetrics(trace, build.wallMs);
}

function verdicts(
	summaries: Record<string, ReturnType<typeof medians>>,
	transport: Record<string, Metrics>,
) {
	const one = summaries["1"];
	const four = summaries["4"];
	const auto = summaries.auto;
	const result: Record<string, unknown> = {};
	if (one && four) {
		const speedup = one.recordsFromBuildMs / four.recordsFromBuildMs;
		const cpuRatio = four.cpuBuildToRecordsMs / one.cpuBuildToRecordsMs;
		result.speedupAt4 = {
			value: round(speedup, 2),
			pass: speedup >= THRESHOLDS.speedupAt4,
		};
		result.cpuRatioAt4 = {
			value: round(cpuRatio, 2),
			pass: cpuRatio <= THRESHOLDS.cpuRatioAt4,
		};
		result.speedupAt4FromProcessStart = round(one.recordsMs / four.recordsMs, 2);
		result.cpuRatioAt4FromProcessStart = round(
			four.cpuThroughRecordsMs / one.cpuThroughRecordsMs,
			2,
		);
	}
	result.coordinatorOver200Ms = Object.entries(summaries)
		.filter(([, summary]) => summary.coordinatorOverheadMs > THRESHOLDS.coordinatorMs)
		.map(([arm]) => arm);
	result.transportShare = Object.fromEntries(
		Object.entries(transport).map(([arm, metrics]) => {
			const share =
				(metrics.postMs + (metrics.codecMs ?? 0)) / metrics.cpuThroughRecordsMs;
			return [
				arm,
				{ value: round(share, 4), flagged: share > THRESHOLDS.transportShare },
			];
		}),
	);
	if (one && auto) {
		const added = auto.recordsFromBuildMs - one.recordsFromBuildMs;
		result.autoAddedMs = {
			value: round(added),
			withinSmallProgramBudget:
				added <=
				Math.max(THRESHOLDS.tinyMs, THRESHOLDS.tinyFraction * one.recordsFromBuildMs),
		};
	}
	return result;
}

const pack = resolvePack(values.pack);
const variants = values.variants.split(",").map(parseGraphVariant);
const sizes = numberList(values.sizes);
const repeats = Number(values.repeats);
const pairs = Number(values.pairs);
const terms = Number(values.terms);
const modules = Number(values.modules);
const armList = arms();
const manifest = captureRunManifest(
	"scaling",
	{ variants, sizes, terms, modules, repeats, pairs, arms: armList, inputs: INPUTS },
	{ pack },
);

const scratch = scratchDirectory("scaling");
const results: Array<Record<string, unknown>> = [];
let determinism: unknown;
let tiny: unknown;
try {
	// Prime Node's compile cache for the coordinator and helper threads, as any earlier CLI run would.
	{
		const root = path.join(scratch, "prime");
		const graph = writeGraph(path.join(root, "graph"), { ...DEFAULT_GRAPH, leaves: 64 });
		requireBuild(
			"prime",
			cliBuild({
				entry: graph.entry,
				output: path.join(root, "out", "app"),
				store: path.join(root, "store"),
				pack,
				traceFile: path.join(root, "trace.json"),
				args: ["--workers", "1", "--coordinator-compiles"],
			}),
		);
	}

	for (const variant of variants) {
		for (const leaves of sizes) {
			const directory = path.join(scratch, `${variant}-${leaves}`);
			const graph = writeGraph(path.join(directory, "graph"), {
				leaves,
				modules,
				variant,
				terms,
			});
			const workload: Workload = {
				variant,
				leaves,
				graph,
				expected: oracle(graph.entry, INPUTS),
			};
			const samples: Array<Sample> = [];
			for (let roundIndex = 0; roundIndex < repeats; roundIndex++) {
				for (let offset = 0; offset < armList.length; offset++) {
					const arm = armList[(roundIndex + offset) % armList.length]!;
					samples.push({
						round: roundIndex,
						arm: arm.label,
						metrics: runBuild(workload, arm, directory),
					});
				}
			}
			const summaries = Object.fromEntries(
				armList.map((arm) => [
					arm.label,
					medians(samples.filter((sample) => sample.arm === arm.label)),
				]),
			);
			const paired = Object.fromEntries(
				armList
					.filter((arm) => arm.label !== "1")
					.map((arm) => {
						const series = (label: string) =>
							samples
								.filter((sample) => sample.arm === label)
								.sort((left, right) => left.round - right.round)
								.map((sample) => sample.metrics.recordsFromBuildMs);
						return [arm.label, pairedSummary(series("1"), series(arm.label))];
					}),
			);
			const headline: Array<{ one: number; four: number }> = [];
			const one = armList.find((arm) => arm.label === "1");
			const four = armList.find((arm) => arm.label === "4");
			if (one && four) {
				for (let pair = 0; pair < pairs; pair++) {
					const order = pair % 2 === 0 ? [one, four] : [four, one];
					const times = Object.fromEntries(
						order.map((arm) => [
							arm.label,
							runBuild(workload, arm, directory).recordsFromBuildMs,
						]),
					);
					headline.push({ one: times["1"]!, four: times["4"]! });
				}
			}
			const transport: Record<string, Metrics> = {};
			if (values.transport) {
				for (const arm of armList) {
					if (arm.label === "1") continue;
					transport[arm.label] = runBuild(workload, arm, directory, [
						"--trace-transport",
					]);
				}
			}
			const entry = {
				variant,
				leaves,
				sourceBytes: graph.sourceBytes,
				checksum: workload.expected[0]!.stdout.trim(),
				summaries,
				pairedRecordsFromBuildMs: paired,
				...(headline.length > 0
					? {
							headlinePairs: {
								raw: headline,
								summary: pairedSummary(
									headline.map((pair) => pair.one),
									headline.map((pair) => pair.four),
								),
							},
						}
					: {}),
				transport: Object.fromEntries(
					Object.entries(transport).map(([arm, metrics]) => [
						arm,
						{
							requestBytes: metrics.requestBytes,
							replyBytes: metrics.replyBytes,
							codecMs: round(metrics.codecMs ?? 0, 2),
							postMs: round(metrics.postMs, 2),
							cpuThroughRecordsMs: round(metrics.cpuThroughRecordsMs),
						},
					]),
				),
				...(values.transfer ? { transfer: probeTransfer(graph, pack) } : {}),
				...(Number(values.warm) > 0
					? {
							warm: await warmScaling({
								entry: graph.entry,
								pack,
								scratch: directory,
								slots: numberList(values.slots),
								warmups: 3,
								measured: Number(values.warm),
								expected: workload.expected,
							}),
						}
					: {}),
				verdicts: verdicts(summaries, transport),
				records: recordsOf(workload, armList),
				samples,
			};
			results.push(entry);
			report(entry);
			rmSync(directory, { recursive: true, force: true });
		}
	}

	if (!values["no-tiny"]) tiny = tinyProgram();
	if (values.determinism) {
		determinism = checkDeterminism({
			pack,
			scratch: path.join(scratch, "determinism"),
			terms,
			modules,
		});
		process.stdout.write(
			`determinism: ${JSON.stringify(determinism, null, 1).slice(0, 4000)}\n`,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

writeResult(manifest, { thresholds: THRESHOLDS, results, tiny, determinism });

/**
 * The two-function fixture with the automatic policy and two slots against one: a
 * program too small to share must not pay for the machinery that shares work.
 */
function tinyProgram() {
	const directory = path.join(scratch, "tiny");
	const source = path.join(directory, "source");
	cpSync(path.join(repositoryRoot, "bench/poc/fixtures/two-function"), source, {
		recursive: true,
	});
	const entry = path.join(source, "main.js");
	const workload: Workload = {
		variant: "wide",
		leaves: 2,
		graph: { root: source, entry, files: [], leaves: [], sourceBytes: 0 },
		expected: oracle(entry, [["7"], ["abc"]]),
	};
	const tinyArms = armList.filter((arm) => ["1", "2", "auto"].includes(arm.label));
	const rounds = Math.max(5, repeats);
	const samples: Array<Sample> = [];
	for (let roundIndex = 0; roundIndex < rounds; roundIndex++) {
		for (let offset = 0; offset < tinyArms.length; offset++) {
			const arm = tinyArms[(roundIndex + offset) % tinyArms.length]!;
			samples.push({
				round: roundIndex,
				arm: arm.label,
				metrics: runBuild(workload, arm, directory),
			});
		}
	}
	const summaries = Object.fromEntries(
		tinyArms.map((arm) => [
			arm.label,
			medians(samples.filter((sample) => sample.arm === arm.label)),
		]),
	);
	const result = {
		summaries,
		verdicts: verdicts(summaries, {}),
		records: recordsOf(workload, tinyArms),
		samples,
	};
	process.stdout.write(
		`tiny two-function, through records from build start (process start): ${tinyArms.map((arm) => `${arm.label} ${summaries[arm.label]?.recordsFromBuildMs} (${summaries[arm.label]?.recordsMs}) ms`).join(", ")}; auto added ${JSON.stringify(result.verdicts.autoAddedMs)}\n`,
	);
	return result;
}

function report(entry: {
	variant: string;
	leaves: number;
	summaries: Record<string, ReturnType<typeof medians>>;
	verdicts: Record<string, unknown>;
	transfer?: unknown;
	warm?: unknown;
}) {
	const columns = [
		["arm", () => ""],
		["records", (s) => s.recordsMs],
		["fromBuild", (s) => s.recordsFromBuildMs],
		["cpuBuild", (s) => s.cpuBuildToRecordsMs],
		["jobCpu", (s) => s.jobCpuMs],
		["coord", (s) => s.coordinatorOverheadMs],
		["helpers", (s) => s.helpers],
		["start", (s) => s.helperStartupMs],
		["overlap", (s) => s.overlap],
		["chain", (s) => s.criticalChainMs],
		["rssMb", (s) => s.peakRssMb],
	] as const satisfies ReadonlyArray<
		readonly [string, (s: ReturnType<typeof medians>) => unknown]
	>;
	const lines = [`${entry.variant} ${entry.leaves} leaves, medians in ms`];
	lines.push(`  ${columns.map(([name]) => name.padStart(9)).join("")}`);
	for (const [arm, summary] of Object.entries(entry.summaries)) {
		const cells = columns.map(([, pick], index) =>
			(index === 0 ? arm : String(pick(summary))).padStart(9),
		);
		lines.push(`  ${cells.join("")}`);
	}
	lines.push(`  verdicts ${JSON.stringify(entry.verdicts)}`);
	if (entry.transfer) lines.push(`  transfer ${JSON.stringify(entry.transfer)}`);
	if (entry.warm) lines.push(`  warm ${JSON.stringify(entry.warm)}`);
	process.stdout.write(`${lines.join("\n")}\n`);
}
