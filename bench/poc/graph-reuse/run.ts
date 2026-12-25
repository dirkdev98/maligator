import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { sha256 } from "../../../src/store/store.ts";
import { recordedBuild } from "../build-record.ts";
import type { BuildRecord } from "../build-record.ts";
import { captureRunManifest, writeResult } from "../manifest.ts";
import { DEFAULT_GRAPH, editLeaf, leafConstants, writeGraph } from "../scaling/graph.ts";
import type { GeneratedGraph, GraphOptions } from "../scaling/graph.ts";
import {
	cli,
	median,
	numberList,
	oracle,
	resolvePack,
	round,
	scratchDirectory,
} from "../scaling/harness.ts";
import type { Expected, TraceDocument } from "../scaling/harness.ts";

/**
 * R10 graph reuse: the dependency work of a fresh private edit next to a cold build.
 * Each workload is built cold, then edited `--edits` times, every edit a new value
 * of one private, non-inlined leaf expression, so no earlier record can satisfy it.
 *
 *   node bench/poc/graph-reuse/run.ts [--imports 8,32,128] [--leaves 256,1024,4096]
 *     [--leaves-per-module 8] [--edits 3] [--label <name>] [--pack <pack.json>]
 *
 * - imports-N: an entry importing N modules, each with one private leaf.
 * - leaves-L: the generated wide graph with L independent leaves spread over
 *   L / `--leaves-per-module` modules, so the module graph grows with L.
 *
 * Counters and stage times come from traced builds in one store. Wall time and
 * retired instructions come from untraced builds of the same edits in a second
 * store, so tracing stays outside the timed runs. Every product must print what Node
 * prints, and the final products of both stores must equal a cold build of the edited
 * source in a third store byte for byte. Times on a shared laptop are indicative.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		imports: { type: "string", default: "8,32,128" },
		leaves: { type: "string", default: "256,1024,4096" },
		"leaves-per-module": { type: "string", default: "8" },
		edits: { type: "string", default: "3" },
		label: { type: "string", default: "current" },
	},
});

const INPUTS = [["7"], ["-3"]];
const pack = resolvePack(values.pack);
const importSizes = values.imports === "" ? [] : numberList(values.imports);
const leafSizes = values.leaves === "" ? [] : numberList(values.leaves);
const leavesPerModule = Number(values["leaves-per-module"]);
const edits = Number(values.edits);
const manifest = captureRunManifest(
	"graph-reuse",
	{
		label: values.label,
		imports: importSizes,
		leaves: leafSizes,
		leavesPerModule,
		edits,
		inputs: INPUTS,
	},
	{ pack },
);

/** The dependency work an edit should not scale with, and the work it must still do. */
const COUNTERS = [
	"nodesCreated",
	"importEdgesCopied",
	"linkOrderEntries",
	"linkOrderSteps",
	"indexRebuilds",
	"indexUpdates",
	"reachabilitySteps",
	"moduleVisits",
	"modulesReopened",
	"familyVisits",
	"emissions",
	"lowerings",
	"bodyLoads",
	"moduleRecordReads",
	"recordReads",
	"recordBytesRead",
	"sourceChecks",
	"linkInputsTrusted",
	"linkInputsVerified",
	"inputsRechecked",
] as const;

/** Stages by what they spend time on; stages of other names are reported by name only. */
const STAGE_GROUPS: Readonly<Record<string, ReadonlyArray<string>>> = {
	validation: [
		"head",
		"validate-inputs",
		"validate-resolutions",
		"verify-archives",
		"verify-product",
		"recheck-inputs",
	],
	symbolCheck: ["symbol-check"],
	assembly: [
		"buckets",
		"link",
		"write-image",
		"assemble-image",
		"patch",
		"publish",
		"persist-modules",
		"persist",
		"record-identities",
	],
};

interface Workload {
	readonly name: string;
	readonly modules: number;
	readonly leaves: number;
	readonly entry: string;
	/** Rewrites one private leaf to a value no earlier edit used. */
	edit(round: number): void;
}

function importsWorkload(root: string, imports: number): Workload {
	const source = path.join(root, "graph");
	const module = (index: number) => `lib/m${String(index).padStart(3, "0")}.js`;
	const body = (value: number) =>
		`function leaf(x) {\n\treturn x * 2 + ${value};\n}\n\nexport function sum(x) {\n\treturn leaf(x) + 1;\n}\n`;
	mkdirSync(path.join(source, "lib"), { recursive: true });
	writeFileSync(path.join(source, "package.json"), '{ "type": "module" }\n');
	for (let index = 0; index < imports; index++)
		writeFileSync(path.join(source, module(index)), body(index + 1));
	const lines = Array.from(
		{ length: imports },
		(_, index) => `import { sum as s${index} } from "./${module(index)}";`,
	);
	const sums = Array.from({ length: imports }, (_, index) => `s${index}(n)`);
	writeFileSync(
		path.join(source, "main.js"),
		`${lines.join("\n")}\n\nconst n = Number(process.argv[2]);\nconsole.log(${sums.join(" + ")});\n`,
	);
	const edited = Math.floor(imports / 2);
	return {
		name: `imports-${imports}`,
		modules: imports + 1,
		leaves: imports,
		entry: path.join(source, "main.js"),
		edit: (round) => writeFileSync(path.join(source, module(edited)), body(1000 + round)),
	};
}

function leavesWorkload(root: string, leaves: number): Workload {
	const modules = Math.max(1, Math.floor(leaves / leavesPerModule));
	const options: GraphOptions = {
		leaves,
		modules,
		variant: "wide",
		terms: DEFAULT_GRAPH.terms,
	};
	const graph: GeneratedGraph = writeGraph(path.join(root, "graph"), options);
	const leaf = graph.leaves[Math.floor(graph.leaves.length / 2)]!;
	return {
		name: `leaves-${leaves}`,
		modules: modules + 1,
		leaves,
		entry: graph.entry,
		edit: (round) => {
			const constants = leafConstants(options, leaf);
			constants[0] = 1000 + round;
			editLeaf(graph, leaf, constants);
		},
	};
}

interface Target {
	readonly store: string;
	readonly output: string;
	readonly traceFile: string;
}

function target(root: string, name: string): Target {
	const directory = path.join(root, name);
	mkdirSync(path.join(directory, "out"), { recursive: true });
	return {
		store: path.join(directory, "store"),
		output: path.join(directory, "out", "app"),
		traceFile: path.join(directory, "trace.json"),
	};
}

function traced(
	workload: Workload,
	at: Target,
	label: string,
	expected: ReadonlyArray<Expected>,
): { trace: TraceDocument; record: BuildRecord } {
	return recordedBuild({
		label: `${workload.name} ${label}`,
		entry: workload.entry,
		output: at.output,
		store: at.store,
		pack,
		traceFile: at.traceFile,
		expected,
	});
}

/** One untraced CLI build: wall time, and on macOS retired instructions from `time -l`. */
function timed(
	workload: Workload,
	at: Target,
	label: string,
	expected: ReadonlyArray<Expected>,
): { wallMs: number; instructions?: number } {
	const argv = [
		cli,
		"build",
		workload.entry,
		"-o",
		at.output,
		"--pack",
		pack,
		"--store",
		at.store,
	];
	const darwin = process.platform === "darwin";
	const started = performance.now();
	const result = darwin
		? spawnSync("/usr/bin/time", ["-l", process.execPath, ...argv], { encoding: "utf8" })
		: spawnSync(process.execPath, argv, { encoding: "utf8" });
	const wallMs = performance.now() - started;
	if (result.status !== 0)
		throw new Error(
			`${workload.name} ${label}: build failed (${result.status}):\n${result.stderr}`,
		);
	for (const run of expected) {
		const actual = spawnSync(at.output, [...run.args], { encoding: "utf8" });
		if (actual.stdout !== run.stdout || actual.status !== run.status)
			throw new Error(
				`${workload.name} ${label}: the executable differs from Node for ${run.args}`,
			);
	}
	const instructions = /(\d+)\s+instructions retired/.exec(result.stderr)?.[1];
	return {
		wallMs: round(wallMs),
		...(instructions === undefined ? {} : { instructions: Number(instructions) }),
	};
}

function stageMs(trace: TraceDocument): Record<string, number> {
	const byName: Record<string, number> = {};
	for (const stage of trace.stages)
		byName[stage.name] = (byName[stage.name] ?? 0) + stage.endMs - stage.startMs;
	const groups: Record<string, number> = {};
	for (const [group, names] of Object.entries(STAGE_GROUPS))
		groups[group] = round(
			names.reduce((sum, name) => sum + (byName[name] ?? 0), 0),
			2,
		);
	return {
		...groups,
		...Object.fromEntries(
			Object.entries(byName).map(([name, ms]) => [name, round(ms, 2)]),
		),
	};
}

function summary(trace: TraceDocument) {
	return {
		mode: trace.mode,
		counters: Object.fromEntries(
			COUNTERS.map((name) => [name, trace.counters[name] ?? null]),
		),
		stagesMs: stageMs(trace),
		recordsMs: round(trace.timings.records ?? Number.NaN, 1),
		publishedMs: round(trace.timings.published ?? Number.NaN, 1),
		rediscoverBecause: trace.details.rediscoverBecause ?? null,
	};
}

function measure(workload: Workload, root: string) {
	const tracedTarget = target(root, "traced");
	const timedTarget = target(root, "timed");
	let expected = oracle(workload.entry, INPUTS);
	const cold = traced(workload, tracedTarget, "cold", expected);
	const coldTimed = timed(workload, timedTarget, "cold", expected);
	const editRuns: Array<{
		summary: ReturnType<typeof summary>;
		record: BuildRecord;
		timed: ReturnType<typeof timed>;
	}> = [];
	for (let index = 1; index <= edits; index++) {
		workload.edit(index);
		expected = oracle(workload.entry, INPUTS);
		const edit = traced(workload, tracedTarget, `edit ${index}`, expected);
		editRuns.push({
			summary: summary(edit.trace),
			record: edit.record,
			timed: timed(workload, timedTarget, `edit ${index}`, expected),
		});
	}
	const clean = target(root, "clean");
	traced(workload, clean, "clean", expected);
	const digest = (file: string) => sha256(readFileSync(file));
	const identical =
		digest(clean.output) === digest(tracedTarget.output) &&
		digest(clean.output) === digest(timedTarget.output);
	if (!identical)
		throw new Error(`${workload.name}: an edited product differs from a cold build`);
	const last = editRuns.at(-1)!.summary;
	process.stdout.write(
		`${values.label} ${workload.name}: cold ${coldTimed.wallMs} ms, edit median ${median(editRuns.map((run) => run.timed.wallMs))} ms; edit ${JSON.stringify(last.counters)} stages ${JSON.stringify({ validation: last.stagesMs.validation, symbolCheck: last.stagesMs.symbolCheck, assembly: last.stagesMs.assembly })}\n`,
	);
	return {
		workload: workload.name,
		modules: workload.modules,
		leaves: workload.leaves,
		cold: { summary: summary(cold.trace), record: cold.record, timed: coldTimed },
		edits: editRuns,
		editMedianWallMs: median(editRuns.map((run) => run.timed.wallMs)),
		editMedianInstructions: editRuns.every((run) => run.timed.instructions !== undefined)
			? median(editRuns.map((run) => run.timed.instructions!))
			: null,
		identicalToCold: identical,
	};
}

const scratch = scratchDirectory("graph-reuse");
const results: Array<ReturnType<typeof measure>> = [];
try {
	const workloads: Array<(root: string) => Workload> = [
		...importSizes.map((size) => (root: string) => importsWorkload(root, size)),
		...leafSizes.map((size) => (root: string) => leavesWorkload(root, size)),
	];
	for (const [index, make] of workloads.entries()) {
		const root = path.join(scratch, String(index));
		mkdirSync(root);
		results.push(measure(make(root), root));
		rmSync(root, { recursive: true, force: true });
	}
	writeResult(manifest, { label: values.label, indicative: true, results });
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
