/**
 * Self-hosting probe (requirements R03, B4 and B6): can the new compiler build its
 * own encoder kernel, the A64 encoder and Mach-O object writer of the Darwin arm64
 * output path, so compiler helpers could run as native code instead of Node threads?
 *
 * - control: `encode.ts` on Node over the frozen graph's instruction counts, the same
 *   batch and checksum as `bench/poc/native-host`.
 * - build: the new compiler on `encode.ts` and the real `src/compiler` sources it
 *   imports. A compiled kernel runs on the same batch and must match the checksum.
 * - workers: whether a compiled program may import `maligator:workers`.
 * - discovery: every construct the subset lacks, in the order the compiler reports
 *   them, by working around each one in a scratch copy (see `discover.ts`), and a
 *   census of every occurrence in the sources.
 * - participants: the batch on Node with one and four participants, the reference a
 *   native helper has to beat on readiness and CPU for identical output.
 *
 *   nice -n 15 node bench/poc/selfhost/run.ts --pack <pack.json> [--work <dir>]
 *     [--repeats=5] [--max-rounds=100]
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { median, runCommand, type CommandRecord } from "../controls/command.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import { captureRunManifest, repositoryRoot, writeResult } from "../manifest.ts";
import {
	census,
	discover,
	importClosure,
	labelOf,
	lineStarts,
	ScratchFile,
	topLevelFunctions,
	typeScriptCensus,
	type BuildAttempt,
	type Diagnostic,
	type Location,
	type Occurrence,
} from "./discover.ts";

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		work: { type: "string", default: path.join(".cache", "poc", "selfhost") },
		repeats: { type: "string", default: "5" },
		"max-rounds": { type: "string", default: "100" },
	},
});
const pack = values.pack ?? process.env.MALIGATOR_DRIVER_PACK;
if (pack === undefined)
	throw new Error(
		"--pack <pack.json> or $MALIGATOR_DRIVER_PACK is required; `node src/runtime-pack/prepare.ts` prints one",
	);
if (process.platform !== "darwin")
	throw new Error("the probe reads rusage counters from Darwin's /usr/bin/time -l");
const repeats = Number(values.repeats);
const maxRounds = Number(values["max-rounds"]);
const work = path.resolve(repositoryRoot, values.work);
mkdirSync(work, { recursive: true });

const node = process.execPath;
const cli = path.join(repositoryRoot, "src", "driver", "cli.ts");
const entry = "bench/poc/selfhost/encode.ts";
const sha256 = (bytes: Uint8Array | string) =>
	createHash("sha256").update(bytes).digest("hex");
const relative = (file: string) => path.relative(repositoryRoot, file);

const graphFile = path.join(repositoryRoot, "bench/poc/fixtures/legacy-graph/graph.json");
const graph = readLegacyGraph(graphFile);
const sizesFile = path.join(work, "input", "instructions.json");
mkdirSync(path.dirname(sizesFile), { recursive: true });
writeFileSync(sizesFile, JSON.stringify(graph.functions.instructions));
const input = {
	graph: { path: relative(graphFile), sha256: sha256(readFileSync(graphFile)) },
	sizes: {
		path: relative(sizesFile),
		sha256: sha256(readFileSync(sizesFile)),
		column: "instructions",
		functions: graph.functions.instructions.length,
		words: graph.functions.instructions.reduce((sum, value) => sum + value, 0),
	},
};

/** Counters of Darwin's `time -l`, which reports them on stderr after the command's own output. */
interface Rusage {
	readonly realMs: number;
	readonly userMs: number;
	readonly systemMs: number;
	readonly instructions: number;
	readonly cycles: number;
	readonly maxRssBytes: number;
}

function rusageOf(stderr: string): Rusage {
	const times = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(stderr);
	const counter = (name: string) => {
		const found = new RegExp(`(\\d+)\\s+${name}`).exec(stderr);
		return found ? Number(found[1]) : Number.NaN;
	};
	return {
		realMs: Number(times?.[1]) * 1000,
		userMs: Number(times?.[2]) * 1000,
		systemMs: Number(times?.[3]) * 1000,
		instructions: counter("instructions retired"),
		cycles: counter("cycles elapsed"),
		maxRssBytes: counter("maximum resident set size"),
	};
}

function measured<T>(label: string, argv: ReadonlyArray<string>) {
	const record = runCommand(label, ["/usr/bin/time", "-l", ...argv], {
		keepOutput: 16384,
	});
	if (record.status !== 0)
		throw new Error(
			`${label} exited ${String(record.status)}: ${record.stderr.slice(-2000)}`,
		);
	const output = JSON.parse(record.stdout.trim().split("\n").at(-1)!) as T;
	return { wallMs: record.wallMs, rusage: rusageOf(record.stderr), output };
}

function diagnosticsOf(stderr: string): Array<Diagnostic> {
	const found: Array<Diagnostic> = [];
	for (const line of stderr.split("\n")) {
		const match = /^(.+?):(\d+):(\d+): (.+)$/.exec(line);
		if (match)
			found.push({
				file: match[1]!,
				line: Number(match[2]),
				column: Number(match[3]),
				message: match[4]!,
			});
	}
	return found;
}

function build(label: string, entryFile: string, output: string): CommandRecord {
	rmSync(output, { force: true });
	return runCommand(
		label,
		[
			node,
			cli,
			"build",
			entryFile,
			"-o",
			output,
			"--pack",
			pack!,
			"--workers",
			"0",
			"--persist",
			"off",
			"--store",
			path.join(work, "store"),
		],
		{ keepOutput: 64 * 1024 },
	);
}

/**
 * A build of an unmodified program: it compiles or reports diagnostics. Anything else,
 * such as a pack prepared for another ABI, says nothing about the subset.
 */
function checkedBuild(label: string, entryFile: string, output: string): CommandRecord {
	const record = build(label, entryFile, output);
	if (record.status !== 0 && diagnosticsOf(record.stderr).length === 0)
		throw new Error(`${label} failed without diagnostics: ${record.stderr.slice(-2000)}`);
	return record;
}

interface EncodeOutput {
	readonly checksum: string;
	readonly functions: number;
	readonly objectBytes: number;
	readonly readyMs: number;
	readonly encodeMs: number;
	readonly hashMs: number;
}

process.stdout.write("control: encode.ts on Node\n");
const control = measured<EncodeOutput>("node encode", [
	node,
	path.join(repositoryRoot, entry),
	sizesFile,
]);

process.stdout.write("build: encode.ts with the new compiler\n");
const executable = path.join(work, "out", "encode");
mkdirSync(path.dirname(executable), { recursive: true });
const faithful = checkedBuild(
	"build encode",
	path.join(repositoryRoot, entry),
	executable,
);
const native =
	faithful.status === 0
		? (() => {
				const run = measured<EncodeOutput>("native encode", [executable, sizesFile]);
				return {
					...run,
					checksumMatches: run.output.checksum === control.output.checksum,
					objectBytesMatch: run.output.objectBytes === control.output.objectBytes,
				};
			})()
		: undefined;

process.stdout.write("workers: import of maligator:workers\n");
const probeRoot = path.join(work, "workers-probe");
rmSync(probeRoot, { recursive: true, force: true });
mkdirSync(probeRoot, { recursive: true });
writeFileSync(path.join(probeRoot, "package.json"), '{ "type": "module" }\n');
writeFileSync(
	path.join(probeRoot, "probe.js"),
	'import { Worker } from "maligator:workers";\nconsole.log(1);\n',
);
const workersProbe = checkedBuild(
	"build workers probe",
	path.join(probeRoot, "probe.js"),
	path.join(probeRoot, "probe"),
);

process.stdout.write("discovery: ");
const sources = importClosure(repositoryRoot, entry);
const files = sources.map(
	(source) =>
		new ScratchFile(source, readFileSync(path.join(repositoryRoot, source), "utf8")),
);
const discovery = discover({
	root: path.join(work, "scratch"),
	files,
	maxRounds,
	build(entryFile): BuildAttempt {
		const record = build("discovery round", entryFile, path.join(work, "out", "scratch"));
		process.stdout.write(".");
		return {
			status: record.status,
			wallMs: record.wallMs,
			diagnostics: diagnosticsOf(record.stderr),
			stderrTail: record.stderr.slice(-4000),
		};
	},
});
process.stdout.write(` ${discovery.outcome} after ${discovery.rounds.length} rounds\n`);

const stripped = new Map(
	sources.map((source) => [
		source,
		stripTypeScriptTypes(readFileSync(path.join(repositoryRoot, source), "utf8"), {
			mode: "strip",
		}),
	]),
);
const functionsOf = new Map(
	[...stripped].map(([source, text]) => [source, topLevelFunctions(text)]),
);
interface Found extends Location {
	readonly key: string;
	readonly detail?: string;
}
// Type stripping keeps every offset, so census positions are positions in the original.
const found: Array<Found> = sources.flatMap((source) => {
	const text = stripped.get(source)!;
	const starts = lineStarts(text);
	const locate = (occurrence: Occurrence): Found => {
		let line = 0;
		while (line + 1 < starts.length && starts[line + 1]! <= occurrence.offset) line++;
		return {
			key: occurrence.key,
			file: source,
			line: line + 1,
			column: occurrence.offset - starts[line]! + 1,
			...(occurrence.detail === undefined ? {} : { detail: occurrence.detail }),
		};
	};
	return [
		...typeScriptCensus(readFileSync(path.join(repositoryRoot, source), "utf8")),
		...census(
			source,
			text,
			source === entry ? "entry" : "dependency",
			(module, name) => functionsOf.get(module)?.has(name) === true,
		),
	].map(locate);
});

/** The entry holds host services; every other module is the kernel. */
const isHost = (file: string) => file === entry;
const tally = (items: ReadonlyArray<{ detail?: string }>) => {
	const counts: Record<string, number> = {};
	for (const item of items)
		if (item.detail !== undefined) counts[item.detail] = (counts[item.detail] ?? 0) + 1;
	return Object.keys(counts).length > 0 ? counts : undefined;
};
const locationText = (at: Location) => `${at.file}:${at.line}:${at.column}`;

const order: Array<string> = [];
for (const diagnostic of discovery.diagnostics) {
	if (diagnostic.resolution === "cascade" || diagnostic.construct === "") continue;
	if (!order.includes(diagnostic.construct)) order.push(diagnostic.construct);
}
const censusOnly = [...new Set(found.map((item) => item.key))].filter(
	(key) => !order.includes(key),
);
const constructs = [...order, ...censusOnly].map((key, index) => {
	const reports = discovery.diagnostics.filter(
		(diagnostic) => diagnostic.construct === key && diagnostic.resolution !== "deferred",
	);
	// A worked-around node never comes back, so each of its reports is one occurrence,
	// even where a left-nested chain such as `a | b | c` reports several at one position.
	// An unhandled diagnostic comes back every round.
	const unique = [
		...reports.filter((report) => report.resolution !== "unhandled"),
		...new Map(
			reports
				.filter((report) => report.resolution === "unhandled")
				.map((report) => [`${locationText(report.at)} ${report.message}`, report]),
		).values(),
	];
	const occurrences = found.filter((item) => item.key === key);
	const kernel = occurrences.filter((item) => !isHost(item.file));
	const host = occurrences.filter((item) => isHost(item.file));
	const reportedHostOnly =
		unique.length > 0 && unique.every((report) => isHost(report.at.file));
	return {
		rank: index + 1,
		key,
		label: labelOf(key),
		firstRound: reports[0]?.round,
		messages: [
			...new Set(reports.map((report) => report.message.replace(/`[^`]*`/g, "`…`"))),
		],
		resolution: unique.some((report) => report.resolution === "unhandled")
			? "unhandled"
			: unique.length > 0
				? "worked-around"
				: "census-only",
		scope:
			kernel.length > 0 || (occurrences.length === 0 && !reportedHostOnly)
				? "kernel"
				: "host",
		reported: unique.length,
		firstReported: [...new Set(unique.map((report) => locationText(report.at)))].slice(
			0,
			3,
		),
		census: {
			kernel: kernel.length,
			host: host.length,
			first: kernel.concat(host).slice(0, 3).map(locationText),
			...(tally(occurrences) ? { detail: tally(occurrences) } : {}),
		},
	};
});

process.stdout.write("participants: Node at 1 and 4\n");
interface ParticipantsOutput {
	readonly checksum: string;
	readonly participants: number;
	readonly objectBytes: number;
	readonly readyMs: number;
	readonly helperReadyMs: ReadonlyArray<number>;
	readonly doneMs: number;
	readonly cpuUserMs: number;
	readonly cpuSystemMs: number;
}
const participantsArgv = (count: number) => [
	node,
	path.join(repositoryRoot, "bench/poc/selfhost/participants.ts"),
	sizesFile,
	String(count),
];
const runParticipants = (count: number) => {
	const run = measured<ParticipantsOutput>(
		`participants ${count}`,
		participantsArgv(count),
	);
	return {
		participants: count,
		wallMs: run.wallMs,
		rusage: run.rusage,
		checksum: run.output.checksum,
		objectBytes: run.output.objectBytes,
		readyMs: run.output.readyMs,
		helperReadyMs: run.output.helperReadyMs,
		doneMs: run.output.doneMs,
		cpuMs: run.output.cpuUserMs + run.output.cpuSystemMs,
	};
};
// Discarded: brings the sources and Node into the page cache.
runParticipants(1);
runParticipants(4);
const pairs = Array.from({ length: repeats }, (_, index) => {
	const order = index % 2 === 0 ? [1, 4] : [4, 1];
	const [first, second] = order.map(runParticipants);
	return first!.participants === 1
		? { one: first!, four: second! }
		: { one: second!, four: first! };
});
const summarize = (runs: ReadonlyArray<ReturnType<typeof runParticipants>>) => ({
	cpuMs: median(runs.map((run) => run.cpuMs)),
	instructions: median(runs.map((run) => run.rusage.instructions)),
	cycles: median(runs.map((run) => run.rusage.cycles)),
	wallMs: median(runs.map((run) => run.wallMs)),
	readyMs: median(runs.map((run) => run.readyMs)),
	doneMs: median(runs.map((run) => run.doneMs)),
	maxRssBytes: median(runs.map((run) => run.rusage.maxRssBytes)),
	firstHelperReadyMs:
		runs[0]!.helperReadyMs.length > 0
			? median(runs.map((run) => Math.min(...run.helperReadyMs)))
			: undefined,
});
const checksums = [
	...new Set([
		control.output.checksum,
		...pairs.flatMap((pair) => [pair.one.checksum, pair.four.checksum]),
	]),
];
const one = summarize(pairs.map((pair) => pair.one));
const four = summarize(pairs.map((pair) => pair.four));
const cpuRatios = pairs.map((pair) => pair.four.cpuMs / pair.one.cpuMs);
const ratio = (values: ReadonlyArray<number>) => ({
	median: median(values),
	min: Math.min(...values),
	max: Math.max(...values),
});
const cycleRatios = pairs.map((pair) => pair.four.rusage.cycles / pair.one.rusage.cycles);
const instructionRatios = pairs.map(
	(pair) => pair.four.rusage.instructions / pair.one.rusage.instructions,
);
const participants = {
	argv: { one: participantsArgv(1), four: participantsArgv(4) },
	protocol: `one discarded run each, then ${repeats} pairs alternating which count runs first; four participants are the coordinator and three helper threads`,
	checksums,
	checksumsMatch: checksums.length === 1,
	one,
	four,
	cpuRatio: ratio(cpuRatios),
	instructionRatio: ratio(instructionRatios),
	cycleRatio: ratio(cycleRatios),
	raw: pairs,
};

const blocked = constructs.filter(
	(construct) =>
		construct.resolution !== "census-only" ||
		construct.census.kernel + construct.census.host > 0,
);
const data = {
	input,
	control: { argv: [node, entry, relative(sizesFile)], ...control },
	build: {
		argv: faithful.argv,
		status: faithful.status,
		wallMs: faithful.wallMs,
		diagnostics: diagnosticsOf(faithful.stderr),
		compiled: faithful.status === 0,
	},
	native,
	workers: {
		argv: workersProbe.argv,
		status: workersProbe.status,
		diagnostics: diagnosticsOf(workersProbe.stderr),
		exposed: workersProbe.status === 0,
	},
	discovery: {
		sources,
		outcome: discovery.outcome,
		rounds: discovery.rounds,
		...(discovery.stderrTail ? { stderrTail: discovery.stderrTail } : {}),
		summary: {
			constructs: blocked.length,
			kernel: blocked.filter((construct) => construct.scope === "kernel").length,
			host: blocked.filter((construct) => construct.scope === "host").length,
			unhandled: blocked.filter((construct) => construct.resolution === "unhandled")
				.length,
			censusOnly: blocked.filter((construct) => construct.resolution === "census-only")
				.length,
		},
		constructs,
		diagnostics: discovery.diagnostics,
	},
	participants,
	falsifier: {
		statement:
			"if a native helper is ready within 20 ms but four participants still use over 1.15x one-participant CPU for identical output, changing hosts alone is not enough",
		nativeTestable: native !== undefined,
		...(native === undefined
			? {
					reason: `the kernel does not compile: ${blocked.length} constructs the subset lacks, and compiled programs cannot import maligator:workers`,
				}
			: {}),
		nodeReference: {
			firstHelperReadyMs: four.firstHelperReadyMs,
			cpuRatio: participants.cpuRatio.median,
			instructionRatio: participants.instructionRatio.median,
			cycleRatio: participants.cycleRatio.median,
			identicalOutput: participants.checksumsMatch,
		},
	},
};

const manifest = captureRunManifest(
	"selfhost",
	{ protocol: { repeats, maxRounds }, work: relative(work), indicative: true },
	{ pack },
);
writeResult(manifest, data);
process.stdout.write(
	`${data.discovery.summary.constructs} constructs (${data.discovery.summary.kernel} kernel, ${data.discovery.summary.host} host); Node 4/1 CPU ${participants.cpuRatio.median.toFixed(2)}x, instructions ${participants.instructionRatio.median.toFixed(2)}x\n`,
);
