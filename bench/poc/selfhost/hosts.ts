// Usage: nice -n 15 node bench/poc/selfhost/hosts.ts [--smoke] [--pairs n] [--series name] [--pack pack.json] [--native-driver exe] [--workloads startup,compiler,express,markdown] [--slots 1,2,4,8,auto] [--cases off,full,unchanged,recovery,edit,watch,public]
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { decodeRecord, sha256 } from "../../../src/store/store.ts";
import { runCommand } from "../controls/command.ts";
import type { CommandRecord } from "../controls/command.ts";
import {
	captureRunManifest,
	parsePower,
	repositoryRoot,
	withPortablePaths,
	resultDirectory,
	validateRunManifest,
} from "../manifest.ts";
import { DEFAULT_GRAPH, editLeaf, leafConstants, writeGraph } from "../scaling/graph.ts";
import {
	cli,
	epochNow,
	median,
	percentile,
	resolvePack,
	WatchProcess,
} from "../scaling/harness.ts";
import type { TraceDocument } from "../scaling/harness.ts";
import { expressControl } from "./hosts-express.ts";

const cases = [
	"off",
	"full",
	"unchanged",
	"recovery",
	"edit",
	"watch",
	"public",
] as const;
const workloads = ["startup", "compiler", "express", "markdown"] as const;
const hosts = ["node", "native"] as const;
type Host = (typeof hosts)[number];
type Workload = (typeof workloads)[number];
type BuildCase = Exclude<(typeof cases)[number], "watch" | "public">;
type Slot = 1 | 2 | 4 | 8 | "auto";

const usage = readFileSync(new URL(import.meta.url), "utf8")
	.split("\n")[0]!
	.slice(3);
const { values } = parseArgs({
	options: {
		help: { type: "boolean" },
		plan: { type: "string" },
		smoke: { type: "boolean" },
		pairs: { type: "string" },
		series: { type: "string" },
		pack: { type: "string" },
		"native-driver": { type: "string" },
		scratch: { type: "string" },
		revision: { type: "string" },
		workloads: { type: "string" },
		slots: { type: "string" },
		cases: { type: "string" },
	},
});
if (values.help) {
	process.stdout.write(`${usage}\n`);
	process.stdout.write(
		"--scratch <dir> sets the temporary root. --revision <sha> identifies an exported snapshot. --plan=json shows the selection.\n" +
			"--pairs <n> runs exactly n interleaved pairs per cell without identical-run controls or diagnostics, on any power source, and marks the run indicative. --series <name> names the result files (default hosts).\n",
	);
	process.exit(0);
}
assert(
	process.platform === "darwin" && process.arch === "arm64",
	"This matrix uses Darwin arm64 packs and /usr/bin/time -lp.",
);

function select<T extends string>(raw: string, choices: ReadonlyArray<T>): Array<T> {
	const requested = new Set(raw.split(","));
	const selected = choices.filter((choice) => requested.has(choice));
	assert(selected.length === requested.size, `Choose from ${choices.join(", ")}: ${raw}`);
	return selected;
}

const smoke = values.smoke === true;
const fixedPairs = values.pairs === undefined ? undefined : Number(values.pairs);
assert(
	fixedPairs === undefined || (Number.isInteger(fixedPairs) && fixedPairs > 0),
	"--pairs takes a positive integer",
);
const series = values.series ?? "hosts";
assert(
	/^[a-z0-9-]+$/.test(series),
	"--series takes lowercase letters, digits and dashes",
);
// Fixed pairs skip noise controls and diagnostics, so their numbers stay indicative.
const indicative = smoke || fixedPairs !== undefined;
const selectedWorkloads = select(
	values.workloads ?? (smoke ? "startup,compiler" : workloads.join(",")),
	workloads,
);
const selectedCases = select(values.cases ?? (smoke ? "off" : cases.join(",")), cases);
const slots = select(values.slots ?? (smoke ? "1,4" : "1,2,4,8"), [
	"1",
	"2",
	"4",
	"8",
	"auto",
]).map((slot): Slot =>
	slot === "auto" ? slot : (Number(slot) as Exclude<Slot, "auto">),
);
assert(slots.includes(1), "Include one slot for the scaling control.");
const controlPairs = fixedPairs !== undefined ? 0 : smoke ? 1 : 5;
const minPairs = fixedPairs ?? (smoke ? 2 : 5);
const maxPairs = fixedPairs ?? (smoke ? 2 : 15);
const watchEdits = smoke ? 3 : 200;
const recordBudget = 1.15;
const regressionFlag = 1.05;
if (values.plan !== undefined) {
	assert.equal(values.plan, "json", "Use --plan=json");
	process.stdout.write(
		`${JSON.stringify({ smoke, indicative, series, workloads: selectedWorkloads, cases: selectedCases, slots, controlPairs, minPairs, maxPairs, watchEdits }, null, 2)}\n`,
	);
	process.exit(0);
}
const node = process.execPath;
const scratchRoot = path.resolve(
	values.scratch ?? path.join(repositoryRoot, ".cache/poc/hosts"),
);
mkdirSync(scratchRoot, { recursive: true });
const scratch = mkdtempSync(path.join(realpathSync(scratchRoot), "run-"));

function checked(
	label: string,
	argv: ReadonlyArray<string>,
	options?: Parameters<typeof runCommand>[2],
) {
	const command = runCommand(label, argv, { timeoutMs: 120_000, nice: true, ...options });
	assert.equal(
		command.status,
		0,
		`${label}: ${command.error ?? command.signal ?? command.status}\n${command.stderr}\n${command.stdout}`,
	);
	return command;
}

function shaFile(file: string) {
	return sha256(readFileSync(file));
}

function osSample(command: CommandRecord) {
	const number = (pattern: RegExp) => {
		const match = pattern.exec(command.stderr)?.[1];
		return match === undefined ? null : Number(match);
	};
	const seconds = (field: "real" | "user" | "sys") =>
		number(new RegExp(`^${field} ([0-9.]+)$`, "m"));
	const userSeconds = seconds("user");
	const systemSeconds = seconds("sys");
	return {
		wallMs: command.wallMs,
		timeWallSeconds: seconds("real"),
		userSeconds,
		systemSeconds,
		treeCpuMs:
			userSeconds === null || systemSeconds === null
				? null
				: (userSeconds + systemSeconds) * 1000,
		instructionsRetired: number(/^\s*(\d+)\s+instructions retired$/m),
		maxRssBytes: number(/^\s*(\d+)\s+maximum resident set size$/m),
	};
}

function timed(
	label: string,
	args: ReadonlyArray<string>,
	options?: Parameters<typeof runCommand>[2],
) {
	const command = checked(label, ["/usr/bin/time", "-lp", ...args], options);
	return { command, resources: osSample(command) };
}

function workerFlags(slots: Slot) {
	if (slots === "auto") return ["--workers", "auto"];
	return slots === 1
		? ["--workers", "0"]
		: ["--workers", String(slots - 1), "--coordinator-compiles"];
}

interface Build {
	readonly entry: string;
	readonly output: string;
	readonly store: string;
	readonly slots: Slot;
}

let pack: string;
let executable: string;
let manifest: ReturnType<typeof captureRunManifest> | undefined;
const warnings: Array<string> = [];

function buildArgs(
	host: Host,
	run: Build,
	persist: "off" | "full",
	extra: ReadonlyArray<string> = [],
) {
	return [
		...(host === "node" ? [node, cli] : [executable]),
		"build",
		run.entry,
		"-o",
		run.output,
		"--pack",
		pack,
		"--store",
		run.store,
		"--link",
		"linker",
		"--placement",
		"production",
		"--persist",
		persist,
		...workerFlags(run.slots),
		...extra,
	];
}

function cleanState(run: Build) {
	rmSync(run.output, { force: true });
	rmSync(run.store, { recursive: true, force: true });
}

function persistence(kind: BuildCase) {
	return kind === "off" ? "off" : "full";
}

function restart(kind: BuildCase) {
	return kind === "unchanged" || kind === "recovery" || kind === "edit";
}

function workChecks(kind: BuildCase, trace: TraceDocument) {
	const c = trace.counters;
	if (kind === "unchanged")
		return {
			unchanged: trace.mode === "unchanged",
			zeroReadsHelpersAndLinks: [
				c.bodyOpens,
				c.bodyLoads,
				c.workerLaunches,
				c.linkJobs,
				c.emissions,
			].every((n) => n === 0),
		};
	if (kind === "recovery")
		return { zeroEmissions: c.emissions === 0, relinked: c.linkJobs === 1 };
	if (kind === "edit")
		return {
			oneAffectedFamily: [c.emissions, c.lowerings, c.objectsChanged].every(
				(n) => n === 1,
			),
		};
	return {};
}

function summarizeTrace(trace: TraceDocument) {
	const stages: Record<
		string,
		{ spans: number; wallMs: number; cpuMs: number; coordinatorCpuMs: number }
	> = {};
	for (const span of trace.stages) {
		const stats = (stages[span.name] ??= {
			spans: 0,
			wallMs: 0,
			cpuMs: 0,
			coordinatorCpuMs: 0,
		});
		stats.spans++;
		stats.wallMs += span.endMs - span.startMs;
		stats.cpuMs += (span.cpuUs ?? 0) / 1000;
		stats.coordinatorCpuMs += (span.threadCpuUs ?? 0) / 1000;
	}
	const participants = [
		...new Set(
			trace.jobs.flatMap((job) =>
				job.participant !== undefined && job.receivedMs !== undefined
					? [job.participant]
					: [],
			),
		),
	]
		.sort((a, b) => a - b)
		.map((participant) => {
			const done = trace.jobs.filter(
				(job) =>
					job.participant === participant &&
					job.receivedMs !== undefined &&
					job.dispatchedMs !== undefined &&
					job.startedMs !== undefined &&
					job.finishedMs !== undefined,
			);
			const sum = (pick: (job: (typeof done)[number]) => number) =>
				done.reduce((total, job) => total + pick(job), 0);
			const optionalSum = (pick: (job: (typeof done)[number]) => number | undefined) =>
				done.some((job) => pick(job) !== undefined) ? sum((job) => pick(job) ?? 0) : null;
			return {
				participant,
				completedJobs: done.length,
				jobCpuMs: sum((job) => (job.cpuUs ?? 0) / 1000),
				workMs: sum((job) => job.finishedMs! - job.startedMs!),
				analyzeMs: sum((job) => job.analyzeMs ?? 0),
				emitMs: sum((job) => job.emitMs ?? 0),
				queueMs: sum((job) => job.dispatchedMs! - job.readyMs),
				transportAndReplyMs: sum(
					(job) => job.startedMs! - job.dispatchedMs! + job.receivedMs! - job.finishedMs!,
				),
				requestBytes: optionalSum((job) => job.requestBytes),
				replyBytes: optionalSum((job) => job.replyBytes),
				codecMs: optionalSum((job) => job.codecMs),
				postMs: optionalSum((job) => job.postMs),
			};
		});
	const emitted = trace.families.filter((family) => family.action === "emitted");
	const done = trace.jobs.filter(
		(job) => job.startedMs !== undefined && job.receivedMs !== undefined,
	);
	const coordinatorJobCpuMs = done
		.filter((job) => job.participant === 0)
		.reduce((total, job) => total + (job.cpuUs ?? 0) / 1000, 0);
	const helperJobs = done.filter((job) => job.participant !== 0);
	const coordinatorRecords = trace.coordinatorCpu.records;
	const ofType = (type: string) => done.filter((job) => job.type === type);
	const phaseEnd = (type: string) =>
		ofType(type).length ? Math.max(...ofType(type).map((job) => job.receivedMs!)) : null;
	const phaseStart = (type: string) =>
		ofType(type).length ? Math.min(...ofType(type).map((job) => job.readyMs)) : null;
	// Where the coordinator thread spends the build, and how long helpers wait for it.
	const scheduling = {
		firstJobReadyMs: done.length ? Math.min(...done.map((job) => job.readyMs)) : null,
		lastReplyMs: done.length ? Math.max(...done.map((job) => job.receivedMs!)) : null,
		compileEndMs: phaseEnd("compile"),
		emitStartMs: phaseStart("emit"),
		coordinatorJobs: done.length - helperJobs.length,
		coordinatorJobCpuMs,
		coordinatorOutsideJobsCpuMs:
			coordinatorRecords === undefined
				? null
				: (coordinatorRecords.userUs + coordinatorRecords.systemUs) / 1000 -
					coordinatorJobCpuMs,
		meanHelperReplyWaitMs: helperJobs.length
			? helperJobs.reduce((total, job) => total + job.receivedMs! - job.finishedMs!, 0) /
				helperJobs.length
			: null,
	};
	return {
		scheduling,
		timings: trace.timings,
		cpu: trace.cpu,
		coordinatorCpu: trace.coordinatorCpu,
		mode: trace.mode,
		participants,
		helpers: trace.workerThreads.map((worker) => ({
			...worker,
			startupMs: worker.readyMs === undefined ? null : worker.readyMs - worker.startMs,
		})),
		workerTotals: trace.details.workerTotals,
		stages,
		counters: trace.counters,
		store: trace.details.storeCounters,
		publication: trace.details.publication,
		generatedObjectBytes: trace.families.length
			? emitted.reduce((sum, family) => sum + family.objectSize, 0)
			: trace.counters.emissions === 0
				? 0
				: null,
		emittedFamilies: emitted.length <= 1 ? emitted.map((family) => family.id) : undefined,
		product: trace.product,
	};
}

interface Product {
	readonly sha256: string;
	readonly bytes: number;
}
function product(file: string): Product {
	return { sha256: shaFile(file), bytes: statSync(file).size };
}

interface Observation {
	readonly path: string;
	readonly digest: string | null;
}

function readInputs(store: string) {
	const dir = path.join(store, "records/product");
	const files = readdirSync(dir);
	assert.equal(files.length, 1, "The fresh audit store must have one product head.");
	const record = decodeRecord<{
		observations: ReadonlyArray<Observation>;
		modules: ReadonlyArray<{ id: string; role: string }>;
	}>(readFileSync(path.join(dir, files[0]!)));
	assert(record, "Invalid product head");
	for (const item of record.value.observations) {
		if (item.digest !== null)
			assert.equal(shaFile(item.path), item.digest, `Input changed: ${item.path}`);
		// Absent observations are part of the resolution contract.
		else assert(!existsSync(item.path), `Input appeared: ${item.path}`);
	}
	return {
		inputs: record.value.observations.toSorted((a, b) => a.path.localeCompare(b.path)),
		workerEntries: record.value.modules
			.filter((module) => module.role === "worker")
			.map((module) => module.id),
	};
}

function audit(run: Build) {
	const evidence = hosts.map((host) => {
		cleanState(run);
		const command = checked(`input audit ${host}`, buildArgs(host, run, "full"));
		return { host, command, graph: readInputs(run.store), product: product(run.output) };
	});
	const [a, b] = evidence;
	assert.deepEqual(a!.graph, b!.graph, "Hosts observed different input graphs");
	assert.deepEqual(a!.product, b!.product, "Hosts produced different cold executables");
	cleanState(run);
	const clean = checked("clean cache-disabled oracle", buildArgs("node", run, "off"));
	const expected = product(run.output);
	assert.deepEqual(expected, a!.product, "Full persistence changed the clean executable");
	cleanState(run);
	return {
		graph: a!.graph,
		clean: expected,
		commands: [...evidence.map((item) => item.command), clean],
	};
}

const inputArgs = ["7"];
const entryPaths = {
	compiler: path.join(repositoryRoot, "src/driver/cli.ts"),
	express: path.join(repositoryRoot, "bench/http/express-server.cjs"),
	markdown: path.join(repositoryRoot, "bench/markdown/md2html.mjs"),
};
const traceFile = path.join(scratch, "trace.json");

function startupEntry() {
	const directory = path.join(scratch, "startup");
	mkdirSync(directory);
	writeFileSync(path.join(directory, "package.json"), '{"type":"module"}\n');
	writeFileSync(
		path.join(directory, "lib.js"),
		"export function greet(name) {\n\treturn `hello from the ${name}`;\n}\n\nexport function total(values) {\n\treturn values.reduce((sum, value) => sum + value, 0);\n}\n",
	);
	const entry = path.join(directory, "main.js");
	writeFileSync(
		entry,
		'import { greet, total } from "./lib.js";\n\nconst items = [3, 5, 8, 13];\nconsole.log(greet("compiler"));\nconsole.log(`total of ${items.join(", ")} is ${total(items)}`);\n',
	);
	return entry;
}

function withEditFixture() {
	const options = DEFAULT_GRAPH;
	const graph = writeGraph(path.join(scratch, "edit"), options);
	const leaf = graph.leaves[0]!;
	const file = path.join(graph.root, leaf.file);
	const original = readFileSync(file);
	const numbers = leafConstants(options, leaf);
	numbers[0] = numbers[0]! + 1;
	return {
		entry: graph.entry,
		change: () => {
			editLeaf(graph, leaf, numbers);
		},
		restore: () => {
			writeFileSync(file, original);
		},
	};
}

function trial(
	host: Host,
	run: Build,
	kind: BuildCase,
	expected: Product,
	mode: "timed" | "trace" | "transport",
	edit?: ReturnType<typeof withEditFixture>,
) {
	cleanState(run);
	edit?.restore();
	if (restart(kind)) checked(`seed ${host}`, buildArgs(host, run, "full"));
	if (kind === "recovery") rmSync(run.output);
	if (kind === "edit") edit!.change();
	const loadBefore = loadavg()[0];
	if (mode === "timed") {
		const sample = timed(`${kind} ${host}`, buildArgs(host, run, persistence(kind)));
		assert.deepEqual(
			product(run.output),
			expected,
			`${kind} ${host}: timed output differs from clean`,
		);
		return { ...sample, trace: undefined, checks: {}, loadBefore };
	}
	rmSync(traceFile, { force: true });
	const args = ["--trace", traceFile];
	// Family listing opens reused records after publication. Keep the restart and recovery counters clean.
	if (kind === "unchanged" || kind === "recovery") args.push("--trace-brief");
	if (mode === "transport") args.push("--trace-transport");
	const command = checked(
		`${kind} ${host} ${mode}`,
		buildArgs(host, run, persistence(kind), args),
	);
	const trace = JSON.parse(readFileSync(traceFile, "utf8")) as TraceDocument;
	assert(
		trace.ok &&
			trace.timings.records !== undefined &&
			trace.timings.published !== undefined,
		"Missing build marks",
	);
	assert.deepEqual(
		product(run.output),
		expected,
		`${kind} ${host}: replay output differs from clean`,
	);
	const checks = workChecks(kind, trace);
	if (Object.values(checks).some((value) => !value)) {
		const warning = `${kind} ${host} ${run.slots} slots: ${JSON.stringify(checks)}`;
		if (!warnings.includes(warning)) {
			warnings.push(warning);
			process.stderr.write(`${warning}\n`);
		}
	}
	return {
		command,
		resources: undefined,
		trace: summarizeTrace(trace),
		checks,
		loadBefore,
	};
}

type Trial = ReturnType<typeof trial>;
type Pair = {
	readonly node: Trial;
	readonly native: Trial;
	readonly order: ReadonlyArray<Host>;
};
type SlotSamples = {
	readonly slots: Slot;
	readonly controls: Array<{
		host: Host;
		untraced: [Trial, Trial];
		traced: [Trial, Trial];
	}>;
	readonly timed: Array<Pair>;
	readonly traced: Array<Pair>;
};

// Resampling ratios by pair keeps the temporal pairing and avoids a ratio of independent medians.
function interval(ratios: ReadonlyArray<number>) {
	if (!ratios.length || !ratios.every((value) => Number.isFinite(value) && value > 0))
		return null;
	let state = 0x45a143c1;
	const boot = Array.from({ length: 10_000 }, () =>
		median(
			ratios.map(() => {
				state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
				return ratios[Math.floor((state / 2 ** 32) * ratios.length)]!;
			}),
		),
	);
	return {
		pairs: ratios.length,
		median: median(ratios),
		low: percentile(boot, 0.025),
		high: percentile(boot, 0.975),
	};
}

function paired(pairs: ReadonlyArray<Pair>, value: (trial: Trial) => number) {
	return interval(pairs.map((pair) => value(pair.native) / value(pair.node)));
}
const exit = (trial: Trial) => trial.resources!.wallMs;
const cpu = (trial: Trial) => trial.resources!.treeCpuMs ?? NaN;
const records = (trial: Trial) => trial.trace!.timings.records!;
const publication = (trial: Trial) => trial.trace!.timings.published!;
const recordsCpu = (trial: Trial) => {
	const sample = trial.trace!.cpu.records;
	return sample === undefined ? NaN : (sample.userUs + sample.systemUs) / 1000;
};

function classify(value: ReturnType<typeof interval>, threshold: number) {
	if (value === null || value.pairs < 5) return "indicative";
	if (value.high <= threshold) return "at-or-below";
	if (value.low > threshold) return "above";
	return "inconclusive";
}

function compareSlots(samples: SlotSamples, one: SlotSamples, label: string) {
	const wall = paired(samples.timed, exit);
	const throughRecords = paired(samples.traced, records);
	const scaling = Object.fromEntries(
		hosts.map((host) => [
			host,
			{
				recordsSpeedup: interval(
					samples.traced.map(
						(pair, i) => records(one.traced[i]![host]) / records(pair[host]),
					),
				),
				publicationSpeedup: interval(
					samples.traced.map(
						(pair, i) => publication(one.traced[i]![host]) / publication(pair[host]),
					),
				),
				exitSpeedup: interval(
					samples.timed.map((pair, i) => exit(one.timed[i]![host]) / exit(pair[host])),
				),
				recordsCpuRatio: interval(
					samples.traced.map(
						(pair, i) => recordsCpu(pair[host]) / recordsCpu(one.traced[i]![host]),
					),
				),
				treeCpuRatio: interval(
					samples.timed.map((pair, i) => cpu(pair[host]) / cpu(one.timed[i]![host])),
				),
			},
		]),
	);
	const stageNames = new Set(
		samples.traced.flatMap(({ node, native }) => [
			...Object.keys(node.trace!.stages),
			...Object.keys(native.trace!.stages),
		]),
	);
	const stageWallDifferencesMs = [...stageNames]
		.map((stage) => ({
			stage,
			nativeMinusNode: median(
				samples.traced.map(
					({ node, native }) =>
						(native.trace!.stages[stage]?.wallMs ?? 0) -
						(node.trace!.stages[stage]?.wallMs ?? 0),
				),
			),
		}))
		.sort((a, b) => Math.abs(b.nativeMinusNode) - Math.abs(a.nativeMinusNode));
	const b4 = classify(throughRecords, recordBudget);
	const flagged =
		(throughRecords?.median ?? 0) > regressionFlag ||
		(wall?.median ?? 0) > regressionFlag;
	const format = (r: ReturnType<typeof interval>) =>
		r === null
			? "n/a"
			: `${r.median.toFixed(3)} [${r.low.toFixed(3)}, ${r.high.toFixed(3)}]`;
	process.stdout.write(
		`${label.padEnd(19)} ${samples.slots}  ${format(throughRecords)}  ${format(wall)}  ${b4}${flagged ? "  >5% flag" : ""}\n`,
	);
	for (const host of hosts) {
		const at = (pick: (trial: Trial) => number, pairs: ReadonlyArray<Pair>) =>
			median(pairs.map((pair) => pick(pair[host]))).toFixed(0);
		const ratio = (value: ReturnType<typeof interval>) =>
			value?.median.toFixed(2) ?? "n/a";
		const scale = scaling[host]!;
		process.stdout.write(
			`  ${host.padEnd(6)} records ${at(records, samples.traced)} ms  publication ${at(publication, samples.traced)} ms  exit ${at(exit, samples.timed)} ms  CPU ${at(cpu, samples.timed)} ms  speedup ${ratio(scale.recordsSpeedup)}/${ratio(scale.publicationSpeedup)}/${ratio(scale.exitSpeedup)}  CPU ratio ${ratio(scale.treeCpuRatio)}\n`,
		);
	}
	return {
		wall,
		throughRecords,
		throughPublication: paired(samples.traced, publication),
		b4,
		flagged,
		scaling,
		stageWallDifferencesMs,
	};
}

function writeCase(name: string, data: unknown) {
	assert(manifest, "Missing run manifest");
	const encode = (value: unknown) => {
		let encoded = JSON.stringify(value);
		for (const [file, alias] of [
			[executable, "<native-driver>"],
			[pack, "<pack>"],
			[scratch, "<scratch>"],
		] as const)
			encoded = encoded.replaceAll(JSON.stringify(file).slice(1, -1), alias);
		const portable = JSON.stringify(withPortablePaths(JSON.parse(encoded)));
		assert(
			!/(?:\/Users\/|\/private\/|\/var\/folders\/)/.test(portable),
			"Unmapped absolute path in results",
		);
		return JSON.parse(portable) as unknown;
	};
	const metadata = validateRunManifest(encode(manifest));
	const directory = resultDirectory(metadata.experiment);
	const stamp = metadata.startedAt.replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
	const file = path.join(
		directory,
		`${stamp}-${metadata.host.platform}-${metadata.host.arch}-${series}-${name}.json`,
	);
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		file,
		`${JSON.stringify({ manifest: metadata, data: encode(data) }, null, "\t")}\n`,
		{ flag: "wx" },
	);
	process.stdout.write(`result: ${path.relative(repositoryRoot, file)}\n`);
}

function stripDiagnostic(graph: ReturnType<typeof readInputs>) {
	const files = graph.inputs.flatMap(({ path: file, digest }) =>
		digest !== null && file.endsWith(".ts") ? [file] : [],
	);
	const list = path.join(scratch, "strip-inputs.json");
	writeFileSync(list, JSON.stringify(files));
	const script = `
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { stripCompactTypes } from "./src/compiler/compact-type-strip.ts";
const inputs = JSON.parse(readFileSync(process.argv[2], "utf8")).map(file => [file, readFileSync(file, "utf8")]);
const original = process.argv[1] === "original";
const start = performance.now();
const cpu = process.cpuUsage();
let outputBytes = 0;
for (const [file, text] of inputs) {
	const js = original ? stripTypeScriptTypes(text, { mode: "strip" }) : stripCompactTypes(text, file);
	outputBytes += js.length;
}
const ms = performance.now() - start;
console.log(JSON.stringify({ ms, cpu: process.cpuUsage(cpu), outputCodeUnits: outputBytes, files: inputs.length }));
`;
	const pairs = Array.from({ length: minPairs }, (_, index) =>
		(index % 2 === 0 ? ["original", "shared"] : ["shared", "original"]).map(
			(stripper) => {
				const sample = timed(`strip ${stripper}`, [
					node,
					"--input-type=module",
					"-e",
					script,
					stripper,
					list,
				]);
				return {
					stripper,
					...sample,
					erasure: JSON.parse(sample.command.stdout) as { ms: number },
				};
			},
		),
	);
	return {
		pairs,
		originalToShared: interval(
			pairs.map(
				(pair) =>
					pair.find((item) => item.stripper === "original")!.erasure.ms /
					pair.find((item) => item.stripper === "shared")!.erasure.ms,
			),
		),
	};
}

function compare(
	workload: Workload | "private",
	base: Build,
	kind: BuildCase,
	graph: ReturnType<typeof audit>,
	edit?: ReturnType<typeof withEditFixture>,
) {
	let expected = graph.clean;
	if (edit) {
		edit.change();
		cleanState(base);
		checked("clean edited oracle", buildArgs("node", base, "off"));
		expected = product(base.output);
		edit.restore();
	}
	const samples = slots.map((count): SlotSamples => ({
		slots: count,
		controls: [],
		timed: [],
		traced: [],
	}));
	for (const set of samples) {
		const run = { ...base, slots: set.slots };
		for (const host of hosts) {
			for (let i = 0; i < controlPairs; i++) {
				const untraced = () => trial(host, run, kind, expected, "timed", edit);
				const traced = () => trial(host, run, kind, expected, "trace", edit);
				set.controls.push({
					host,
					untraced: [untraced(), untraced()],
					traced: [traced(), traced()],
				});
			}
		}
	}
	const modePair = (run: Build, order: ReadonlyArray<Host>, mode: "timed" | "trace") => {
		const first = trial(order[0]!, run, kind, expected, mode, edit);
		const second = trial(order[1]!, run, kind, expected, mode, edit);
		return {
			order,
			...(order[0] === "node"
				? { node: first, native: second }
				: { node: second, native: first }),
		};
	};
	for (let i = 0; i < maxPairs; i++) {
		const order = i % 2 === 0 ? hosts : hosts.toReversed();
		const series = i % 2 === 0 ? samples : samples.toReversed();
		for (const set of series) {
			const run = { ...base, slots: set.slots };
			set.timed.push(modePair(run, order, "timed"));
			set.traced.push(modePair(run, order, "trace"));
		}
		if (
			i + 1 >= minPairs &&
			samples.every(
				(set) =>
					classify(paired(set.traced, records), recordBudget) !== "inconclusive" &&
					classify(paired(set.timed, exit), regressionFlag) !== "inconclusive",
			)
		)
			break;
	}
	const label = `${workload}-${kind}`;
	const comparisons = samples.map((set) => ({
		slots: set.slots,
		identicalRunNoise: Object.fromEntries(
			hosts.map((host) => {
				const controls = set.controls.filter((control) => control.host === host);
				return [
					host,
					{
						exit: interval(controls.map(({ untraced: [a, b] }) => exit(b) / exit(a))),
						records: interval(
							controls.map(({ traced: [a, b] }) => records(b) / records(a)),
						),
					},
				];
			}),
		),
		...compareSlots(set, samples[0]!, label),
	}));
	const transport = indicative
		? []
		: slots
				.filter((count) => count !== 1)
				.map((count) =>
					trial("node", { ...base, slots: count }, kind, expected, "transport", edit),
				);
	edit?.restore();
	writeCase(label, {
		workload,
		kind,
		checkedCleanProduct: expected,
		graph,
		archiveStaging:
			kind === "off"
				? { slots: 1, evidence: "segmentWrites, linkInputs and link stage" }
				: null,
		samples,
		comparisons,
		transportDiagnostic: transport,
		...(workload === "compiler" &&
		fixedPairs === undefined &&
		selectedCases.find(
			(item) =>
				item === "off" || item === "full" || item === "unchanged" || item === "recovery",
		) === kind
			? { stripperDiagnostic: stripDiagnostic(graph.graph) }
			: {}),
	});
}

async function watchReplay() {
	const placement = "development";
	const options = { ...DEFAULT_GRAPH, leaves: 4096 };
	const results = [];
	for (const count of slots) {
		for (const workload of ["equal-size", "growth"] as const) {
			for (const host of hosts) {
				const root = path.join(scratch, "watch-source");
				rmSync(root, { force: true, recursive: true });
				const graph = writeGraph(root, options);
				const inputHashes = graph.files.map((file) => ({
					file,
					digest: shaFile(path.join(root, file)),
				}));
				const output = path.join(scratch, "app");
				const store = path.join(scratch, "store");
				cleanState({ entry: graph.entry, output, store, slots: count });
				const args = [
					"--link",
					"linker",
					"--placement",
					placement,
					"--persist",
					"full",
					...workerFlags(count),
				];
				const watch = new WatchProcess({
					entry: graph.entry,
					output,
					store,
					pack,
					args,
					...(host === "native" ? { driver: executable } : {}),
				});
				const edits = [];
				try {
					let generation = 0;
					const nextPublication = async (after: number) => {
						const report = await watch.next(
							(message) =>
								message.type === "build" && (message.generation ?? 0) > generation,
							after,
							30_000,
						);
						assert(
							report?.ok &&
								report.publishedAt !== undefined &&
								report.generation !== undefined,
							`Missing or failed watch generation on ${host} (${count}): ${JSON.stringify(report)}`,
						);
						generation = report.generation;
						return report;
					};
					const verify = () => {
						const expected = checked("watch source oracle", [
							node,
							graph.entry,
							...inputArgs,
						]).stdout;
						const actual = checked("watch published oracle", [
							output,
							...inputArgs,
						]).stdout;
						assert.equal(
							actual,
							expected,
							`Stale or incorrect watch generation ${generation}`,
						);
						return sha256(actual);
					};
					await nextPublication(0);
					verify();
					// Use a distinct leaf for each edit, including the first omitted warmup generation.
					for (let index = 0; index <= watchEdits; index++) {
						const after = watch.messages.length;
						const leaf = graph.leaves[(index * 257) % graph.leaves.length]!;
						const constants = leafConstants(options, leaf);
						const offset = constants[0]!;
						if (workload === "growth") constants.push(1 + (index % 9));
						else
							constants[0] = offset < 10 ? (offset + 1) % 10 : 10 + ((offset - 9) % 90);
						const file = path.join(root, leaf.file);
						editLeaf(graph, leaf, constants);
						const writtenAt = epochNow();
						const report = await nextPublication(after);
						const wallMs = report.publishedAt! - writtenAt;
						assert(wallMs >= 0, "Watch publication preceded the completed write");
						const digest = verify();
						if (index > 0)
							edits.push({
								...report,
								writtenAt,
								wallMs,
								file: leaf.file,
								leaf: leaf.name,
								constants,
								digest,
								inputDigest: shaFile(file),
								deliveryMs:
									report.trigger === undefined
										? null
										: report.trigger.firstEventAt - writtenAt,
								rescan: report.trigger?.reason === "rescan",
								fullLink: (report.counters?.linkJobs ?? 0) > 0,
								copyFallback: (report.counters?.cloneFallbacks ?? 0) > 0,
							});
					}
				} finally {
					assert.equal(await watch.quit(10_000), 0, `Failed to stop ${host} watch`);
				}
				const times = edits.map((edit) => edit.wallMs);
				const summary = {
					medianMs: median(times),
					p95Ms: percentile(times, 0.95),
					maxMs: Math.max(...times),
					fallbackCount: edits.filter(
						(edit) => edit.fullLink || edit.rescan || edit.copyFallback,
					).length,
					linkFallbacks: edits.filter((edit) => edit.fullLink).length,
					notificationFallbacks: edits.filter((edit) => edit.rescan).length,
					copyFallbacks: edits.filter((edit) => edit.copyFallback).length,
				};
				process.stdout.write(
					`watch ${host} ${count} ${workload}  ${summary.medianMs.toFixed(1)} ms median  ${summary.p95Ms.toFixed(1)} ms p95  ${summary.fallbackCount} fallbacks\n`,
				);
				results.push({ count, workload, host, inputHashes, args, edits, summary });
			}
		}
	}
	writeCase("watch", { options, placement, watchEdits, results });
}

function publicCli(workload: Workload, entry: string) {
	const root = path.join(scratch, "public");
	const store = path.join(root, "store");
	const output = path.join(root, ".cache/mal-build/production/host-matrix");
	const environment = { MALIGATOR_RUNTIME_PACK: pack, MALIGATOR_CACHE_DIR: store };
	const rows = [];
	mkdirSync(root, { recursive: true });
	for (const persist of ["off", "full"]) {
		let expected: Product | undefined;
		for (const count of [1, 2, 3]) {
			const argv = [
				node,
				path.join(repositoryRoot, "src/index.ts"),
				"build",
				entry,
				"--name",
				"host-matrix",
				"--production",
				"--verbose",
				"--compile-concurrency",
				String(count),
			];
			if (persist === "full") argv.push("--persist");
			const trials = Array.from({ length: minPairs }, () => {
				rmSync(store, { recursive: true, force: true });
				rmSync(output, { force: true });
				const sample = timed("public CLI cold", argv, { cwd: root, env: environment });
				const observed = product(output);
				expected ??= observed;
				assert.deepEqual(
					observed,
					expected,
					"Public CLI output changed with parallelism",
				);
				return { ...sample, product: observed };
			});
			rows.push({ count, persist, trials });
		}
	}
	writeCase(`${workload}-public`, { workload, rows });
}

async function applicationControl(workload: Workload, run: Build) {
	const result = [];
	const expressSource =
		workload === "express" ? await expressControl([node, run.entry]) : undefined;
	for (const host of hosts) {
		cleanState(run);
		checked(`runnable application ${host}`, buildArgs(host, run, "off"));
		if (workload === "express") {
			const observed = await expressControl([run.output]);
			assert.equal(
				observed.responseSha256,
				expressSource!.responseSha256,
				`Wrong Express response on ${host}`,
			);
			result.push({ host, ...observed });
		} else {
			const argv =
				workload === "compiler"
					? ["--help"]
					: workload === "markdown"
						? ["1"]
						: inputArgs;
			const command = checked(`application ${host}`, [run.output, ...argv]);
			if (workload !== "compiler") {
				const expected = checked("application source oracle", [node, run.entry, ...argv]);
				assert.equal(
					command.stdout,
					expected.stdout,
					`Wrong ${workload} output on ${host}`,
				);
			}
			result.push({ host, command });
		}
	}
	writeCase(`${workload}-application`, { expressSource, result });
}

try {
	const temp = path.join(scratch, "tmp");
	mkdirSync(temp);
	process.env.TMPDIR = temp;
	// Host collectors use different implementations. Compare their defaults under the same environment,
	// without host-specific stress switches, user-provided Node flags or persisted Node bytecode.
	for (const key of Object.keys(process.env)) {
		if (/^MAL_|^NODE_(OPTIONS|COMPILE_CACHE|DISABLE_COMPILE_CACHE)$/.test(key))
			delete process.env[key];
	}
	process.env.NODE_DISABLE_COMPILE_CACHE = "1";
	if (values.revision !== undefined)
		process.env.GIT_CEILING_DIRECTORIES = path.dirname(repositoryRoot);
	const powerContext = () =>
		parsePower(
			checked("power source", ["/usr/bin/pmset", "-g", "batt"]).stdout,
			checked("power policy", ["/usr/bin/pmset", "-g"]).stdout,
		).context;
	assert(
		indicative || powerContext() === "ac",
		"Run the full matrix on AC power, or select --smoke or --pairs.",
	);
	const packStart = performance.now();
	pack = realpathSync(path.resolve(resolvePack(values.pack)));
	const packResolutionMs = performance.now() - packStart;
	executable = path.resolve(values["native-driver"] ?? path.join(scratch, "driver"));
	const bootstrap: Build = {
		entry: entryPaths.compiler,
		store: path.join(scratch, "bootstrap"),
		output: executable,
		slots: 1,
	};
	const nativeBuild =
		values["native-driver"] === undefined
			? checked("native driver bootstrap", buildArgs("node", bootstrap, "off"))
			: undefined;
	const captured = captureRunManifest(
		"selfhost",
		{
			smoke,
			indicative,
			fixedPairs: fixedPairs ?? null,
			selectedWorkloads,
			selectedCases,
			slots,
			controlPairs,
			minPairs,
			maxPairs,
			nativeDriver: {
				product: product(executable),
				command: nativeBuild,
				supplied: nativeBuild === undefined,
			},
			nodeCompileCache: "disabled",
			gcPolicy: "default on each host with ambient MAL_* overrides cleared",
			packResolutionMs,
			lockfileSha256: shaFile(path.join(repositoryRoot, "package-lock.json")),
			link: "linker",
			placement: "production for fresh builds, development for resident watch",
			counters: {
				wall: "Trace-free spawn-to-exit wall, separate process-origin records and publication in traced pairs",
				cpu: "Darwin time user+sys for the waited build tree, rounded to centiseconds. Per-stage CPU covers the compiler process including helpers.",
				rss: "Darwin time maximum resident set size, not a simultaneous sum across child processes",
				instructions: "Darwin time counter as reported by the OS, no stage attribution",
				transport:
					"Queue and transport/reply span estimates overlap with other participants. Codec sizes and times require a separate Node diagnostic. Exact native clone bytes and codec timing are unavailable.",
				cache:
					"Restart/recovery traces omit family listing. Edit traces list families after publication, charging additional record reads.",
				erasure:
					"Driver does not mark its shared eraser separately. The isolated Node diagnostic reads inputs before the clock.",
			},
		},
		{ pack },
	);
	manifest = {
		...captured,
		...(values.revision === undefined ? {} : { revision: values.revision, dirty: [] }),
	};
	process.stdout.write(
		"Workload/case        Slots  Native/Node records [95%]    Native/Node exit [95%]       B4\n",
	);
	const entries = { startup: startupEntry(), ...entryPaths };
	for (const workload of selectedWorkloads) {
		const base: Build = {
			entry: entries[workload],
			output: path.join(scratch, "app"),
			store: path.join(scratch, "store"),
			slots: 1,
		};
		const buildCases = selectedCases.filter(
			(item): item is BuildCase =>
				item !== "edit" && item !== "watch" && item !== "public",
		);
		if (buildCases.length) {
			const graph = audit(base);
			if (workload === "compiler")
				assert(
					graph.graph.workerEntries.includes("src/driver/worker.ts"),
					"Compiler graph lacks the native worker entry",
				);
			for (const kind of buildCases) compare(workload, base, kind, graph);
			await applicationControl(workload, base);
		}
	}
	if (selectedCases.includes("edit")) {
		const edit = withEditFixture();
		const base: Build = {
			entry: edit.entry,
			output: path.join(scratch, "app"),
			store: path.join(scratch, "store"),
			slots: 1,
		};
		const graph = audit(base);
		compare("private", base, "edit", graph, edit);
	}
	if (selectedCases.includes("watch")) await watchReplay();
	if (selectedCases.includes("public")) {
		for (const workload of selectedWorkloads) publicCli(workload, entries[workload]);
	}
	process.stdout.write(
		`End context: ${powerContext()}, load ${loadavg()[0]!.toFixed(2)}\n`,
	);
	if (warnings.length) process.exitCode = 1;
} catch (error) {
	if (manifest !== undefined)
		writeCase("failure", {
			error: error instanceof Error ? error.message : String(error),
			warnings,
		});
	throw error;
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
