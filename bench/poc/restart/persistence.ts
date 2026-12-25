import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { decodeRecord, sha256, Store } from "../../../src/store/store.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";
import { DEFAULT_GRAPH, editLeaf, leafConstants, writeGraph } from "../scaling/graph.ts";
import type { GeneratedGraph, GraphOptions } from "../scaling/graph.ts";
import {
	cpuMs,
	matchesOracle,
	median,
	oracle,
	resolvePack,
	round,
	scratchDirectory,
	storedHead,
} from "../scaling/harness.ts";
import type { TraceDocument } from "../scaling/harness.ts";

/**
 * PoC section 4 cost control: what persistence costs a cold build, and what replaying
 * records costs against recomputing them.
 *
 *   node bench/poc/restart/persistence.ts [--leaves 4096] [--pairs 11]
 *     [--arms off,keys,full] [--replay-rounds 5] [--edits 3] [--pack <pack.json>]
 *
 * An arm is a persistence mode, optionally `label=mode@tree` to run the CLI of another
 * checkout or export, so a candidate change compares against its control in the same
 * minutes. Every build is a new CLI process under `nice -n 15` and `/usr/bin/time -l`
 * with a fresh store and output. Cold arms rotate each round, and alternate groups of
 * rounds run reversed, so drift and load spread over every arm alike. Retired
 * instructions and CPU time are robust to a busy machine; wall time is indicative.
 *
 * - cold: paired cold builds of every arm, with their stages for attribution.
 * - replay: per round, the first `off` and last `full` arm each run cold, unchanged,
 *   missing executable and `--edits` private leaf edits, each in a new process. The
 *   share of a step is its build CPU with records over the same step without them.
 *   Each record class is also replayed in this process from a cold store and set
 *   against the job CPU that produced it.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		leaves: { type: "string", default: "4096" },
		pairs: { type: "string", default: "11" },
		arms: { type: "string", default: "off,keys,full" },
		"replay-rounds": { type: "string", default: "5" },
		edits: { type: "string", default: "3" },
	},
});

const BUDGETS = { coldPersistenceExtra: 0.03, replayShare: 0.25 };
const STAGES = ["discover", "link", "persist", "publish", "shutdown"] as const;
const INPUTS = [["7"], ["-3"]];

interface Arm {
	readonly label: string;
	readonly persist: "off" | "keys" | "full";
	readonly tree: string;
}

function parseArm(text: string): Arm {
	const [label, spec = label] = text.includes("=") ? text.split("=", 2) : [text, text];
	const [persist, tree = repositoryRoot] = spec!.split("@", 2);
	if (persist !== "off" && persist !== "keys" && persist !== "full")
		throw new Error(`unknown persistence mode in arm ${text}`);
	return { label: label!, persist, tree: path.resolve(tree) };
}

const arms = values.arms.split(",").map(parseArm);
const pairs = Number(values.pairs);
const replayRounds = Number(values["replay-rounds"]);
const editCount = Number(values.edits);
const graphOptions: GraphOptions = { ...DEFAULT_GRAPH, leaves: Number(values.leaves) };
const pack = resolvePack(values.pack);
const manifest = captureRunManifest(
	"persistence",
	{ graph: graphOptions, pairs, arms, replayRounds, edits: editCount, budgets: BUDGETS },
	{ pack },
);

interface Sample {
	readonly arm: string;
	readonly round: number;
	readonly step: string;
	readonly wallMs: number;
	/** Whole process, from `/usr/bin/time -l`; undefined off Darwin. */
	readonly instructions: number | undefined;
	/** User plus system CPU of every thread, through the end of the build trace. */
	readonly cpuMs: number;
	/** The same from the start of the build, so Node startup and module loading drop out. */
	readonly buildCpuMs: number;
	readonly maxRssBytes: number;
	readonly stages: Readonly<Record<string, number>>;
	readonly counters: Readonly<Record<string, number>>;
	readonly digest: string;
}

function measure(
	arm: Arm,
	workspace: { graph: GeneratedGraph; root: string },
	step: string,
	roundIndex: number,
): Sample {
	const output = path.join(workspace.root, "out", "app");
	const traceFile = path.join(workspace.root, `trace-${step}.json`);
	const cli = [
		path.join(arm.tree, "src/driver/cli.ts"),
		"build",
		workspace.graph.entry,
		"-o",
		output,
		"--store",
		path.join(workspace.root, "store"),
		"--pack",
		pack,
		"--persist",
		arm.persist,
		"--trace",
		traceFile,
		"--trace-brief",
	];
	const timed = process.platform === "darwin";
	const started = performance.now();
	const result = spawnSync(
		"/usr/bin/nice",
		["-n", "15", ...(timed ? ["/usr/bin/time", "-l"] : []), process.execPath, ...cli],
		{ cwd: arm.tree, encoding: "utf8" },
	);
	const wallMs = performance.now() - started;
	if (result.status !== 0)
		throw new Error(`${arm.label} ${step}: exit ${result.status}\n${result.stderr}`);
	const trace = JSON.parse(readFileSync(traceFile, "utf8")) as TraceDocument;
	const retired = /(\d+)\s+instructions retired/.exec(result.stderr)?.[1];
	const stages: Record<string, number> = {};
	for (const stage of trace.stages) {
		if ((STAGES as ReadonlyArray<string>).includes(stage.name))
			stages[stage.name] = (stages[stage.name] ?? 0) + stage.endMs - stage.startMs;
	}
	return {
		arm: arm.label,
		round: roundIndex,
		step,
		wallMs,
		instructions: retired === undefined ? undefined : Number(retired),
		cpuMs: (trace.resources.userCPUTime + trace.resources.systemCPUTime) / 1000,
		buildCpuMs: cpuMs(trace.cpu.exit) - cpuMs(trace.cpu.buildStart),
		maxRssBytes: trace.resources.maxRSS * 1024,
		stages,
		counters: {
			emissions: trace.counters.emissions ?? 0,
			familyKeys: trace.counters.familyKeys ?? 0,
			recordReads: trace.counters.recordReads ?? 0,
			recordWrites: trace.counters.recordWrites ?? 0,
			segmentWrites: trace.counters.segmentWrites ?? 0,
			outputBytes: trace.counters.outputBytes ?? 0,
		},
		digest: sha256(readFileSync(output)),
	};
}

function newWorkspace(name: string): { graph: GeneratedGraph; root: string } {
	const root = path.join(scratch, name);
	rmSync(root, { recursive: true, force: true });
	return { root, graph: writeGraph(path.join(root, "graph"), graphOptions) };
}

/** Rotated each round; every other group of `arms.length` rounds runs reversed. */
function roundOrder<T>(list: ReadonlyArray<T>, roundIndex: number): Array<T> {
	const order = list.map((_, index) => list[(roundIndex + index) % list.length]!);
	return Math.floor(roundIndex / list.length) % 2 === 1 ? order.reverse() : order;
}

function coldSection() {
	const samples: Array<Sample> = [];
	const expected = new Map<string, boolean>();
	const once = (arm: Arm, roundIndex: number) => {
		// An executable holds the directory of its sources, so every arm builds in the same one.
		const workspace = newWorkspace("cold");
		try {
			const sample = measure(arm, workspace, "cold", roundIndex);
			if (!expected.has(arm.label)) {
				const verdict = matchesOracle(
					path.join(workspace.root, "out", "app"),
					oracle(workspace.graph.entry, INPUTS),
				);
				if (!verdict.ok) throw new Error(`${arm.label}: product differs from Node`);
				expected.set(arm.label, true);
			}
			return sample;
		} finally {
			rmSync(workspace.root, { recursive: true, force: true });
		}
	};
	// Warms Node's bytecode cache for each arm's tree and the file cache for its inputs.
	for (const arm of arms) once(arm, -1);
	for (let roundIndex = 0; roundIndex < pairs; roundIndex++) {
		const measured = roundOrder(arms, roundIndex).map((arm) => once(arm, roundIndex));
		const digests = new Set(measured.map((sample) => sample.digest));
		if (digests.size !== 1)
			throw new Error(`round ${roundIndex}: arms built different products`);
		samples.push(...measured);
		process.stdout.write(
			`cold round ${roundIndex + 1}/${pairs}: ${measured
				.map((sample) => `${sample.arm} ${round(sample.wallMs)} ms`)
				.join(", ")}\n`,
		);
	}
	const series = (
		label: string,
		key: "wallMs" | "cpuMs" | "buildCpuMs" | "instructions",
	) =>
		samples
			.filter((sample) => sample.arm === label)
			.sort((left, right) => left.round - right.round)
			.map((sample) => sample[key] ?? Number.NaN);
	const comparisons: Record<string, unknown> = {};
	for (let control = 0; control < arms.length; control++) {
		for (let candidate = control + 1; candidate < arms.length; candidate++) {
			const a = arms[control]!.label;
			const b = arms[candidate]!.label;
			comparisons[`${a} -> ${b}`] = Object.fromEntries(
				(["wallMs", "cpuMs", "buildCpuMs", "instructions"] as const).map((key) => {
					const base = series(a, key);
					const next = series(b, key);
					const percent = next.map((value, index) => (value / base[index]! - 1) * 100);
					return [
						key,
						{
							control: median(base),
							candidate: median(next),
							delta: pairedSummary(base, next),
							percent: pairedSummary(
								base.map(() => 0),
								percent,
							),
						},
					];
				}),
			);
		}
	}
	const stages = Object.fromEntries(
		arms.map((arm) => [
			arm.label,
			Object.fromEntries(
				STAGES.map((stage) => [
					stage,
					round(
						median(
							samples
								.filter((sample) => sample.arm === arm.label)
								.map((sample) => sample.stages[stage] ?? 0),
						),
						2,
					),
				]),
			),
		]),
	);
	return { comparisons, stages, samples };
}

/** Changes one constant of the `index`th leaf a stride apart, keeping the file size. */
function editLeafAt(graph: GeneratedGraph, index: number): void {
	const count = graph.leaves.length;
	const stride = (Math.floor(count * 0.618) | 1) % count || 1;
	const leaf = graph.leaves[(index * stride) % count]!;
	const constants = leafConstants(graphOptions, leaf);
	constants[0] = constants[0]! < 9 ? constants[0]! + 1 : constants[0]! - 1;
	editLeaf(graph, leaf, constants);
}

/**
 * CPU this process spends reading and verifying every record of a class in a store,
 * the way a build replays them: records and the stored graph are hashed and parsed,
 * segments hashed.
 */
function replayCost(
	store: string,
): Record<string, { files: number; bytes: number; cpuMs: number }> {
	const classes: Record<string, Array<string>> = {
		head: [
			...listFiles(path.join(store, "records", "product")),
			...listFiles(path.join(store, "local", "identities")),
		],
		graph: [new Store(store).blobPath(storedHead(store).graph.digest)],
		module: listFiles(path.join(store, "records", "module")),
		segment: listFiles(path.join(store, "segments")),
	};
	const costs: Record<string, { files: number; bytes: number; cpuMs: number }> = {};
	for (const [name, files] of Object.entries(classes)) {
		const timings: Array<number> = [];
		let bytes = 0;
		// The median of five passes, with the files in the OS cache as a warm build sees them.
		for (let pass = 0; pass < 5; pass++) {
			bytes = 0;
			const start = process.threadCpuUsage();
			for (const file of files) {
				const content = readFileSync(file);
				bytes += content.length;
				if (name === "segment" || name === "graph") sha256(content);
				if (name === "segment") continue;
				if (name === "graph") JSON.parse(content.toString());
				else if (decodeRecord(content) === undefined) throw new Error(`damaged ${file}`);
			}
			const used = process.threadCpuUsage(start);
			timings.push((used.user + used.system) / 1000);
		}
		costs[name] = { files: files.length, bytes, cpuMs: round(median(timings), 2) };
	}
	return costs;
}

function listFiles(directory: string): Array<string> {
	try {
		return readdirSync(directory, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => path.join(entry.parentPath, entry.name));
	} catch {
		return [];
	}
}

function replaySection() {
	const off = arms.find((arm) => arm.persist === "off");
	const full = arms.findLast((arm) => arm.persist === "full");
	if (!off || !full) return undefined;
	const samples: Array<Sample> = [];
	let classes:
		| {
				replay: ReturnType<typeof replayCost>;
				jobCpuMs: number;
				coldBuildCpuMs: number;
		  }
		| undefined;
	for (let roundIndex = 0; roundIndex < replayRounds; roundIndex++) {
		for (const arm of roundOrder([off, full], roundIndex)) {
			const workspace = newWorkspace(`replay-${arm.label}`);
			try {
				const take = (step: string) => {
					const sample = measure(arm, workspace, step, roundIndex);
					samples.push(sample);
					return sample;
				};
				const cold = take("cold");
				if (arm === full && classes === undefined) {
					const trace = JSON.parse(
						readFileSync(path.join(workspace.root, "trace-cold.json"), "utf8"),
					) as TraceDocument;
					classes = {
						replay: replayCost(path.join(workspace.root, "store")),
						jobCpuMs: round(
							trace.jobs.reduce((sum, job) => sum + (job.cpuUs ?? 0), 0) / 1000,
							2,
						),
						coldBuildCpuMs: round(cold.buildCpuMs, 2),
					};
				}
				take("unchanged");
				rmSync(path.join(workspace.root, "out", "app"));
				take("missing");
				for (let index = 0; index < editCount; index++) {
					editLeafAt(workspace.graph, index);
					take(`edit ${index + 1}`);
				}
				const verdict = matchesOracle(
					path.join(workspace.root, "out", "app"),
					oracle(workspace.graph.entry, INPUTS),
				);
				if (!verdict.ok)
					throw new Error(`${arm.label}: edited product differs from Node`);
			} finally {
				rmSync(workspace.root, { recursive: true, force: true });
			}
		}
		process.stdout.write(`replay round ${roundIndex + 1}/${replayRounds} done\n`);
	}
	const stepMedian = (arm: Arm, step: string, key: "buildCpuMs" | "cpuMs" | "wallMs") =>
		median(
			samples
				.filter((sample) => sample.arm === arm.label && sample.step.startsWith(step))
				.map((sample) => sample[key]),
		);
	const shares = Object.fromEntries(
		(["unchanged", "missing", "edit"] as const).map((step) => {
			const share =
				stepMedian(full, step, "buildCpuMs") / stepMedian(off, step, "buildCpuMs");
			return [
				step,
				{
					fullBuildCpuMs: round(stepMedian(full, step, "buildCpuMs"), 2),
					offBuildCpuMs: round(stepMedian(off, step, "buildCpuMs"), 2),
					share: round(share, 3),
					flagged: share > BUDGETS.replayShare,
				},
			];
		}),
	);
	const repays = (key: "cpuMs" | "wallMs") => {
		const coldCost = stepMedian(full, "cold", key) - stepMedian(off, "cold", key);
		const saved = stepMedian(off, "edit", key) - stepMedian(full, "edit", key);
		return {
			coldCostMs: round(coldCost, 2),
			savedPerEditMs: round(saved, 2),
			firstEdit: coldCost <= 0 ? 0 : saved > 0 ? Math.ceil(coldCost / saved) : undefined,
		};
	};
	const recordClasses =
		classes === undefined
			? undefined
			: {
					...classes,
					shares: {
						head: round(classes.replay.head!.cpuMs / classes.coldBuildCpuMs, 4),
						moduleAndSegments: round(
							(classes.replay.module!.cpuMs + classes.replay.segment!.cpuMs) /
								classes.jobCpuMs,
							4,
						),
					},
				};
	return {
		shares,
		recordClasses,
		firstEditRepayingColdCost: { cpu: repays("cpuMs"), wall: repays("wallMs") },
		samples,
	};
}

const scratch = scratchDirectory("persistence");
let cold: ReturnType<typeof coldSection>;
let replay: ReturnType<typeof replaySection>;
try {
	cold = coldSection();
	process.stdout.write(`${JSON.stringify({ stages: cold.stages }, null, 1)}\n`);
	for (const [name, comparison] of Object.entries(cold.comparisons))
		process.stdout.write(`${name}: ${JSON.stringify(comparison)}\n`);
	replay = replaySection();
	if (replay) {
		process.stdout.write(
			`${JSON.stringify(
				{
					shares: replay.shares,
					recordClasses: replay.recordClasses,
					firstEditRepayingColdCost: replay.firstEditRepayingColdCost,
				},
				null,
				1,
			)}\n`,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
writeResult(manifest, { budgets: BUDGETS, cold, replay });
