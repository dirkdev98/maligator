import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { emitFamily } from "../../../src/compiler/compile.ts";
import type { TargetOptions } from "../../../src/compiler/compile.ts";
import { familyInputs, programScope, solveProgram } from "../../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../../src/compiler/graph.ts";
import type { StageProfile } from "../../../src/compiler/profile.ts";
import { analyzeModule } from "../../../src/compiler/source.ts";
import type { AnalyzedModule, ModuleOutline } from "../../../src/compiler/source.ts";
import { recordedBuild } from "../build-record.ts";
import type { BuildRecord } from "../build-record.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import { captureRunManifest, repositoryRoot, writeResult } from "../manifest.ts";
import { median, oracle, resolvePack, round } from "../scaling/harness.ts";
import type { Expected } from "../scaling/harness.ts";
import { judge } from "../workloads/criteria.ts";
import type { Verdict } from "../workloads/criteria.ts";
import { atLine, line } from "./model.ts";
import { graphFile } from "./provenance.ts";
import { drawSample } from "./sample.ts";
import { calibrate, synthesize } from "./synthesize.ts";
import type { SynthesizedProgram } from "./synthesize.ts";

/**
 * Calibrates the B1 stage limits on the frozen legacy graph's size distribution at
 * 1%, 10% and full scale: sample.ts draws each scale, synthesize.ts writes it as a
 * program with the graph's function sizes, cycles and fan-out.
 *
 * Every scale records its input operations, the CPU of each B1 row from an
 * in-process compile on one thread with every stage timed, the managed and external
 * heap bytes each phase reached, and cold CLI builds at one and four slots: CPU
 * through records, the critical path of jobs, persistence, publication and peak
 * RSS. An empty program measures the CLI's fixed cost. Each row is fitted on the 1%
 * and 10% scales against SSA operations and projected before the full scale runs, so
 * the projection's error is measured rather than assumed.
 *
 *   node bench/poc/forecast/calibrate.ts [--rounds 3] [--seed 1] [--pack <pack.json>]
 *     [--dry-run]
 *
 * The bodies are synthetic and the compiler is Node-hosted; only a complete build of
 * the actual graph establishes B1. On a shared machine every number is indicative.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		rounds: { type: "string", default: "3" },
		seed: { type: "string", default: "1" },
		"dry-run": { type: "boolean", default: false },
	},
});
const ROUNDS = Number(values.rounds);
const SEED = Number(values.seed);
const SCALES = [0.01, 0.1, 1] as const;
const INPUTS = [["7"], ["-3"], ["123456"]];

/** B1, through native records on the reference host: one-slot elapsed, four-slot CPU. */
const ROWS = [
	["start", "frontend", "Start, discover, resolve and snapshot", 300, 350],
	["parse", "frontend", "Parse and bind", 600, 700],
	["ssa", "frontend", "Build local SSA and summarize", 1050, 1150],
	["facts", "solver", "Solve interprocedural facts", 1150, 1350],
	["optimize", "optimizer", "Optimize and choose entries", 1500, 1650],
	["plan", "optimizer", "Plan representations, roots and validate", 900, 1000],
	[
		"encode",
		"encoding",
		"Select, allocate, encode and emit required image data",
		2000,
		2250,
	],
	["persist", "persistence", "Persist records and drain workers", 500, 550],
] as const;
type Row = (typeof ROWS)[number][0];
const TOTAL = { oneSlotMs: 8000, fourSlotCpuMs: 9000, fourSlotRecordsMs: 3000 };
/** B1: pack validation, layout, linking, signing, publication and exit after records. */
const PUBLICATION_MS = 1000;

/** Which compiler stages each in-process row charges. */
const STAGES_OF: Partial<Record<Row, ReadonlyArray<string>>> = {
	parse: ["parse", "identify"],
	ssa: ["ssa", "summarize"],
	facts: ["solve"],
	optimize: ["optimize"],
	plan: ["verify"],
	encode: ["encode", "object"],
};
/** Coordinator stages after records that persist and drain. */
const PERSIST_STAGES = [
	"buckets",
	"release",
	"persist-modules",
	"persist",
	"record-identities",
];

const pack = resolvePack(values.pack);
const packManifest = JSON.parse(readFileSync(pack, "utf8")) as {
	minimumOs: string;
	sdk: { version: string };
};
const target: TargetOptions = {
	arch: "arm64",
	minimumOs: packManifest.minimumOs,
	sdk: packManifest.sdk.version,
};
const graph = readLegacyGraph(graphFile);
const scratch = path.join(repositoryRoot, ".cache", "poc", "calibrate");

/**
 * Charges the thread's CPU between two consecutive stage boundaries to the stage
 * that ends there. The compiler starts a new timer per module and per lazily
 * lowered family, so a boundary that only starts a timer charges `other`.
 */
class StageMeter implements StageProfile {
	readonly cpuUs = new Map<string, number>();
	phase = "analyze";
	#mark = process.threadCpuUsage();
	#since = 0;
	#pending = false;

	now(): number {
		const cpu = process.threadCpuUsage();
		if (this.#pending) this.#charge("other");
		this.#since = cpu.user - this.#mark.user + (cpu.system - this.#mark.system);
		this.#mark = cpu;
		this.#pending = true;
		return performance.now();
	}

	add(stage: string): void {
		this.#charge(stage);
	}

	/** Closes the phase: CPU since the last boundary is the phase's own glue. */
	flush(stage = "other"): void {
		this.now();
		this.#charge(stage);
	}

	#charge(stage: string): void {
		const key = `${this.phase}.${stage}`;
		this.cpuUs.set(key, (this.cpuUs.get(key) ?? 0) + this.#since);
		this.#since = 0;
		this.#pending = false;
	}
}

class Peaks {
	readonly phases: Record<string, { heapUsedBytes: number; externalBytes: number }> = {};

	sample(phase: string): void {
		const { heapUsed, external } = process.memoryUsage();
		const peak = (this.phases[phase] ??= { heapUsedBytes: 0, externalBytes: 0 });
		peak.heapUsedBytes = Math.max(peak.heapUsedBytes, heapUsed);
		peak.externalBytes = Math.max(peak.externalBytes, external);
	}
}

/** Compiles the whole program on this thread with every stage charged to a B1 row. */
function inProcess(program: SynthesizedProgram) {
	const peaks = new Peaks();
	const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
	const modules = new Map<string, AnalyzedModule>();
	const started = performance.now();
	const cpuBefore = process.threadCpuUsage();
	const meter = new StageMeter();
	for (const file of program.files) {
		if (!file.endsWith(".js")) continue;
		const text = readFileSync(path.join(program.root, file), "utf8");
		modules.set(
			file,
			analyzeModule(file, file === "main.js" ? "entry" : "dependency", text, {
				digest,
				profile: meter,
			}),
		);
		peaks.sample("analyze");
	}
	meter.flush();
	meter.phase = "solve";
	const outlines = new Map<string, ModuleOutline>(
		[...modules].map(([id, module]) => [id, module.outline]),
	);
	const facts = solveProgram("main.js", outlines, resolveSpecifier);
	meter.flush("solve");
	peaks.sample("solve");
	meter.phase = "emit";
	let objectBytes = 0;
	let families = 0;
	for (const module of modules.values()) {
		for (const summary of module.outline.families) {
			const emitted = emitFamily(
				module,
				summary.name,
				familyInputs(module.outline, summary, false, programScope(facts))!.inputs,
				target,
				meter,
			);
			objectBytes += emitted.object.length;
			families++;
			peaks.sample("emit");
		}
	}
	meter.flush();
	const cpu = process.threadCpuUsage(cpuBefore);
	const stages: Record<string, number> = {};
	for (const [key, us] of meter.cpuUs) stages[key] = us / 1000;
	const byStage = (names: ReadonlyArray<string>) =>
		Object.entries(stages)
			.filter(([key]) => names.includes(key.slice(key.indexOf(".") + 1)))
			.reduce((total, [, ms]) => total + ms, 0);
	const rows = Object.fromEntries(
		Object.entries(STAGES_OF).map(([row, names]) => [row, byStage(names)]),
	) as Record<Row, number>;
	return {
		wallMs: performance.now() - started,
		cpuMs: (cpu.user + cpu.system) / 1000,
		rowsCpuMs: rows,
		unattributedCpuMs: byStage(["other"]),
		stagesCpuMs: stages,
		peaks: peaks.phases,
		families,
		objectBytes,
		operations: [...modules.values()].reduce(
			(total, module) =>
				total +
				module.outline.families.reduce((sum, family) => sum + family.operations, 0),
			0,
		),
	};
}

type InProcess = ReturnType<typeof inProcess>;

/** What a cold CLI build charges to the rows the in-process compile cannot see. */
function cliRows(record: BuildRecord) {
	const inlineCpuMs = record.jobs
		.filter((job) => job.participant === 0)
		.reduce((total, job) => total + (job.cpuMs ?? 0), 0);
	const startupCpuMs = record.cpu.throughRecordsMs! - record.cpu.buildToRecordsMs!;
	const stageCpu = (names: ReadonlyArray<string>) =>
		record.stages
			.filter((stage) => names.includes(stage.name))
			.reduce((total, stage) => total + (stage.cpuMs ?? 0), 0);
	return {
		/** Node startup and loading, then coordinator work outside jobs. */
		startCpuMs: startupCpuMs + record.cpu.coordinatorBuildToRecordsMs! - inlineCpuMs,
		persistCpuMs: stageCpu(PERSIST_STAGES),
		jobCpuMs: record.jobs.reduce((total, job) => total + (job.cpuMs ?? 0), 0),
		cpuThroughRecordsMs: record.cpu.throughRecordsMs!,
		recordsMs: record.clocks.recordsMs!,
		publicationMs: record.clocks.exitMs! - record.clocks.recordsMs!,
		/** The linker and any other tool the CLI ran. */
		toolCpuMs:
			record.cpu.withToolsMs === undefined
				? undefined
				: record.cpu.withToolsMs - record.cpu.totalMs,
		criticalPathMs: record.criticalPath.busyMs,
		criticalPathJobs: record.criticalPath.jobIds.length,
		jobs: record.jobs.length,
		peakRssBytes: record.memory.peakRssBytes,
		peakHeapUsedBytes: record.memory.peakHeapUsedBytes,
		peakExternalBytes: record.memory.peakExternalBytes,
		instructionsRetired: record.cpu.instructionsRetired,
	};
}

type CliRows = ReturnType<typeof cliRows>;

const SLOT_ARGS = {
	1: ["--workers", "0"],
	4: ["--workers", "3", "--coordinator-compiles"],
} as const;

function cliBuilds(
	name: string,
	entry: string,
	expected: ReadonlyArray<Expected>,
): { rows: Record<1 | 4, CliRows>; records: Record<1 | 4, BuildRecord> } {
	const directory = path.join(scratch, name, "builds");
	const samples: Record<1 | 4, Array<CliRows>> = { 1: [], 4: [] };
	const records = {} as Record<1 | 4, BuildRecord>;
	for (let index = 0; index < ROUNDS; index++) {
		for (const slots of index % 2 === 0 ? ([1, 4] as const) : ([4, 1] as const)) {
			const store = path.join(directory, `store-${slots}`);
			rmSync(store, { recursive: true, force: true });
			const { record } = recordedBuild({
				label: `${name}/${slots}#${index}`,
				entry,
				output: path.join(directory, `out-${slots}`, "app"),
				store,
				pack,
				traceFile: path.join(directory, "trace.json"),
				args: SLOT_ARGS[slots],
				expected,
			});
			samples[slots].push(cliRows(record));
			if (index === 0) records[slots] = record;
		}
	}
	const medianRows = (list: ReadonlyArray<CliRows>): CliRows => {
		const keys = Object.keys(list[0]!) as Array<keyof CliRows>;
		return Object.fromEntries(
			keys.map((key) => [
				key,
				median(list.map((entry) => Number(entry[key] ?? Number.NaN))),
			]),
		) as CliRows;
	};
	return { rows: { 1: medianRows(samples[1]), 4: medianRows(samples[4]) }, records };
}

const calibration = calibrate();

interface Scale {
	readonly fraction: number;
	readonly label: string;
	readonly input: {
		readonly functions: number;
		readonly modules: number;
		readonly legacyInstructions: number;
		readonly ssaOperations: number;
		readonly families: number;
		readonly sourceBytes: number;
		readonly sourceSha256: string;
	};
	readonly inProcess: InProcess;
	readonly cli: Record<1 | 4, CliRows>;
	readonly records: Record<1 | 4, BuildRecord>;
}

function measureScale(fraction: number): Scale {
	const label = fraction === 1 ? "full" : `${Math.round(fraction * 100)}pct`;
	const root = path.join(scratch, label);
	rmSync(root, { recursive: true, force: true });
	const sample = drawSample(graph, fraction, SEED);
	const program = synthesize(graph, sample, path.join(root, "program"), {
		calibration,
		inputs: INPUTS.length,
	});
	const expected = oracle(program.entry, INPUTS);
	if (expected.some((entry) => entry.status !== 0))
		throw new Error(`${label}: Node rejects the synthesized program`);
	process.stderr.write(`${label}: ${sample.functions.length} functions, profiling\n`);
	const profiles = Array.from({ length: ROUNDS }, () => inProcess(program));
	const profile = medianProfile(profiles);
	process.stderr.write(`${label}: cold CLI builds\n`);
	const { rows, records } = cliBuilds(label, program.entry, expected);
	const scale: Scale = {
		fraction,
		label,
		input: {
			functions: sample.functions.length,
			modules: sample.modules.length,
			legacyInstructions: sample.functions.reduce(
				(total, index) => total + graph.functions.optimizedInstructions[index]!,
				0,
			),
			ssaOperations: profile.operations,
			families: profile.families,
			sourceBytes: program.sourceBytes,
			sourceSha256: program.sourceSha256,
		},
		inProcess: profile,
		cli: rows,
		records,
	};
	rmSync(root, { recursive: true, force: true });
	return scale;
}

/** The median of each number across rounds; the rest from the first round. */
function medianProfile(list: ReadonlyArray<InProcess>): InProcess {
	const pick = (select: (entry: InProcess) => number) => median(list.map(select));
	const first = list[0]!;
	return {
		...first,
		wallMs: pick((entry) => entry.wallMs),
		cpuMs: pick((entry) => entry.cpuMs),
		unattributedCpuMs: pick((entry) => entry.unattributedCpuMs),
		rowsCpuMs: Object.fromEntries(
			Object.keys(first.rowsCpuMs).map((row) => [
				row,
				pick((entry) => entry.rowsCpuMs[row as Row]),
			]),
		) as Record<Row, number>,
		stagesCpuMs: Object.fromEntries(
			Object.keys(first.stagesCpuMs).map((stage) => [
				stage,
				pick((entry) => entry.stagesCpuMs[stage] ?? 0),
			]),
		),
	};
}

/** One-thread CPU of every row at a scale: in-process where the compiler runs, CLI elsewhere. */
function rowCost(scale: Scale, row: Row): number {
	if (row === "start") return scale.cli[1].startCpuMs;
	if (row === "persist") return scale.cli[1].persistCpuMs;
	return scale.inProcess.rowsCpuMs[row];
}

function emptyProgram() {
	const root = path.join(scratch, "empty", "program");
	rmSync(path.dirname(root), { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
	writeFileSync(path.join(root, "package.json"), '{ "type": "module" }\n');
	writeFileSync(
		path.join(root, "main.js"),
		"const n = Number(process.argv[2]);\nconsole.log(n);\n",
	);
	const entry = path.join(root, "main.js");
	return cliBuilds("empty", entry, oracle(entry, INPUTS));
}

const manifest = captureRunManifest(
	"calibration",
	{
		seed: SEED,
		rounds: ROUNDS,
		scales: SCALES,
		inputs: INPUTS,
		target,
		slotArguments: SLOT_ARGS,
		rows: ROWS,
		total: TOTAL,
		publicationMs: PUBLICATION_MS,
		evidence:
			"indicative: Node-hosted, synthetic bodies on the frozen graph's distribution, shared laptop under nice -n 15",
	},
	{ pack },
);

mkdirSync(scratch, { recursive: true });
let result: Record<string, unknown>;
try {
	const empty = emptyProgram();
	const [small, medium] = [measureScale(SCALES[0]), measureScale(SCALES[1])];
	// Every row's projection is fixed before the full scale is built.
	const fits = Object.fromEntries(
		ROWS.map(([row]) => {
			const fit = line(
				[small, medium].map(
					(scale) => [scale.input.ssaOperations, rowCost(scale, row)] as const,
				),
			);
			return [row, fit];
		}),
	) as Record<Row, { intercept: number; slope: number }>;
	const full = measureScale(SCALES[2]);
	const scales = [small, medium, full];
	const rows = ROWS.map(([row, group, title, oneSlotMs, fourSlotCpuMs]) => {
		const projected = atLine(fits[row], full.input.ssaOperations);
		const measured = rowCost(full, row);
		return {
			row,
			group,
			title,
			limits: { oneSlotMs, fourSlotCpuMs },
			measuredMs: Object.fromEntries(
				scales.map((scale) => [scale.label, round(rowCost(scale, row), 2)]),
			),
			nsPerOperation: Object.fromEntries(
				scales.map((scale) => [
					scale.label,
					round((rowCost(scale, row) * 1e6) / scale.input.ssaOperations, 1),
				]),
			),
			fixedMs: round(fits[row].intercept, 2),
			perOperationNs: round(fits[row].slope * 1e6, 2),
			projectedFullMs: round(projected, 1),
			measuredFullMs: round(measured, 1),
			projectionError: round(projected / measured - 1, 3),
		};
	});
	const fourSlotInflation = full.cli[4].jobCpuMs / full.cli[1].jobCpuMs;
	const verdicts: Array<Verdict> = [
		...rows.map((entry) =>
			judge(
				{
					workload: "calibration full",
					id: `${entry.row}-one-slot`,
					source: "B1",
					rule: `${entry.title}, one-thread CPU at full scale against the one-slot elapsed limit`,
					limit: entry.limits.oneSlotMs,
					bound: "max",
					unit: "ms",
				},
				entry.measuredFullMs,
				{ group: entry.group, projectedFullMs: entry.projectedFullMs },
			),
		),
		judge(
			{
				workload: "calibration full",
				id: "rows-one-slot-total",
				source: "B1",
				rule: "every row together, one thread, through native records",
				limit: TOTAL.oneSlotMs,
				bound: "max",
				unit: "ms",
			},
			round(
				rows.reduce((total, entry) => total + entry.measuredFullMs, 0),
				1,
			),
			{ unattributedInProcessMs: round(full.inProcess.unattributedCpuMs, 1) },
		),
		judge(
			{
				workload: "calibration full",
				id: "cpu-through-records-at-4",
				source: "B1",
				rule: "process CPU through native records at four slots",
				limit: TOTAL.fourSlotCpuMs,
				bound: "max",
				unit: "ms",
			},
			round(full.cli[4].cpuThroughRecordsMs, 1),
			{ jobCpuInflationAt4: round(fourSlotInflation, 3) },
		),
		judge(
			{
				workload: "calibration full",
				id: "records-at-4",
				source: "B1",
				rule: "command start through native records at four slots",
				limit: TOTAL.fourSlotRecordsMs,
				bound: "max",
				unit: "ms",
			},
			round(full.cli[4].recordsMs, 1),
			{ criticalPathMs: round(full.cli[4].criticalPathMs, 1) },
		),
		judge(
			{
				workload: "calibration full",
				id: "publication-at-4",
				source: "B1",
				rule: "native records through exit at four slots: link, publication and exit",
				limit: PUBLICATION_MS,
				bound: "max",
				unit: "ms",
			},
			round(full.cli[4].publicationMs, 1),
			{
				emptyProgramMs: round(empty.rows[4].publicationMs, 1),
				linkerCpuMs:
					full.cli[4].toolCpuMs === undefined
						? undefined
						: round(full.cli[4].toolCpuMs, 1),
			},
		),
	];
	result = {
		evidence:
			"indicative: Node-hosted, synthetic bodies on the frozen graph's distribution, shared laptop under nice -n 15",
		inputOperations: "SSA operations the compiler counts after local optimization",
		fixedOverhead: { empty: empty.rows, records: empty.records },
		scales: scales.map((scale) => ({
			...scale,
			fourSlotRowCpuMs: Object.fromEntries(
				ROWS.map(([row]) => [
					row,
					round(
						rowCost(scale, row) *
							(row === "start" || row === "persist"
								? 1
								: scale.cli[4].jobCpuMs / scale.cli[1].jobCpuMs),
						1,
					),
				]),
			),
		})),
		rows,
		verdicts,
	};
	report(rows, verdicts);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

if (values["dry-run"]) process.stdout.write("dry run: no result written\n");
else writeResult(manifest, result);

function report(
	rows: ReadonlyArray<{
		row: string;
		measuredMs: Record<string, number>;
		fixedMs: number;
		perOperationNs: number;
		projectedFullMs: number;
		measuredFullMs: number;
		projectionError: number;
		limits: { oneSlotMs: number };
	}>,
	verdicts: ReadonlyArray<Verdict>,
) {
	const lines = [
		"row        1pct     10pct     full  fixed  ns/op  projected  error  limit",
	];
	for (const entry of rows)
		lines.push(
			`${entry.row.padEnd(9)}${String(entry.measuredMs["1pct"]).padStart(6)}${String(entry.measuredMs["10pct"]).padStart(10)}${String(entry.measuredMs.full).padStart(9)}${String(entry.fixedMs).padStart(7)}${String(entry.perOperationNs).padStart(7)}${String(entry.projectedFullMs).padStart(11)}${String(entry.projectionError).padStart(7)}${String(entry.limits.oneSlotMs).padStart(7)}`,
		);
	for (const verdict of verdicts)
		lines.push(
			`${verdict.pass ? "pass" : "FAIL"}  ${verdict.id.padEnd(26)} ${verdict.value} (limit ${verdict.limit} ${verdict.unit})`,
		);
	process.stdout.write(`${lines.join("\n")}\n`);
}
