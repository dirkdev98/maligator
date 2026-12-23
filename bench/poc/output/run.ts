/**
 * Output check: three small programs built by the PoC compiler and by the legacy
 * compiler in production mode, run on identical inputs with Node as the output
 * oracle. Execution time comes from identical-run noise and then alternating pairs;
 * allocations come from separate runs with the runtime's GC statistics, heap census
 * and perf counters, so no timed run pays for them; text size counts application
 * code apart from the shared runtime.
 *
 *   node bench/poc/output/run.ts [--programs=numeric,property,boundary] [--size=N]
 *     [--pairs=5] [--allocation-runs=3] [--tree=<legacy export>] [--build-only]
 *
 * Legacy executables are built once under .cache/poc/output/legacy, sharing one
 * cache so the runtime compiles once, and reused while the program source and the
 * legacy revision match. PoC executables are rebuilt into a fresh store every run.
 */
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { decodeRecord, Store } from "../../../src/store/store.ts";
import {
	integerFlag,
	median,
	runCommand,
	selectionFlag,
	withOutputTails,
	type CommandRecord,
} from "../controls/command.ts";
import { legacyRevision, legacyTreeFlag } from "../controls/legacy-tree.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";

const programs = selectionFlag("programs", ["numeric", "property", "boundary"] as const);
type Program = (typeof programs)[number];
const size = integerFlag("size", 30_000_000);
const pairs = integerFlag("pairs", 5);
const allocationRuns = integerFlag("allocation-runs", 3);
const buildOnly = process.argv.includes("--build-only");
const tree = legacyTreeFlag();
const sources = path.join(import.meta.dirname, "programs");
const scratch = path.join(repositoryRoot, ".cache", "poc", "output");
const cli = path.join(repositoryRoot, "src", "driver", "cli.ts");
const oracleInputs = ["0", "1", "1000", "-5", "abc", String(size)];
const statsEnvironment = { MAL_GC_STATS: "1", MAL_HEAP_CENSUS: "1", MAL_PERF_STATS: "1" };

type Side = "legacy" | "poc";

interface Built {
	readonly side: Side;
	readonly executable: string;
	readonly reused: boolean;
	readonly command?: CommandRecord;
	readonly text: TextSize;
}

interface TextSize {
	/** `__text` of the whole executable, runtime included. */
	readonly executableBytes: number;
	/** `__text` of the application's own code. */
	readonly applicationBytes: number;
	readonly attribution: string;
}

function sourceDigest(program: Program): string {
	const hash = createHash("sha256");
	const directory = path.join(sources, program);
	for (const name of readdirSync(directory).sort()) {
		hash
			.update(name)
			.update("\0")
			.update(readFileSync(path.join(directory, name)));
	}
	return hash.digest("hex");
}

/** The bytes of one `__TEXT` section, summed over an archive's members. */
function textSection(file: string, section: string): number {
	const output = runCommand("size", ["/usr/bin/size", "-m", file]).stdout;
	// Executables print `Section __text`, archive members `Section (__TEXT, __text)`.
	const pattern = new RegExp(
		`Section (?:${section}|\\(__TEXT, ${section}\\)): (\\d+)`,
		"g",
	);
	let bytes = 0;
	for (const match of output.matchAll(pattern)) bytes += Number(match[1]);
	return bytes;
}

function preparePack(): string {
	const preset = process.env.MALIGATOR_DRIVER_PACK;
	if (preset !== undefined) return preset;
	const record = runCommand("prepare pack", [
		process.execPath,
		path.join(repositoryRoot, "bench", "poc", "pack", "prepare.ts"),
	]);
	const pack = record.stdout.trim().split("\n").at(-1);
	if (record.status !== 0 || !pack)
		throw new Error(`pack preparation failed\n${record.stderr}`);
	return pack;
}

/**
 * The PoC links each module's families from one archive in the store, so the
 * archives the product names hold exactly the application's code.
 */
function pocApplicationText(root: string): number {
	const store = new Store(root);
	const products = path.join(root, "records", "product");
	const [file, ...others] = readdirSync(products);
	if (file === undefined || others.length > 0)
		throw new Error(`${root}: expected one product record`);
	const product = decodeRecord<{
		modules: ReadonlyArray<{ bucket: { archive: string } }>;
	}>(readFileSync(path.join(products, file)));
	if (product === undefined) throw new Error(`${root}: damaged product record ${file}`);
	let bytes = 0;
	for (const { bucket } of product.value.modules)
		bytes += textSection(store.segmentPath(bucket.archive), "__text");
	return bytes;
}

function buildPoc(program: Program, pack: string): Built {
	const root = path.join(scratch, "poc", program);
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
	const executable = path.join(root, "app");
	const store = path.join(root, "store");
	const command = runCommand(
		`poc build ${program}`,
		[
			process.execPath,
			cli,
			"build",
			path.join(sources, program, "main.js"),
			"-o",
			executable,
			"--pack",
			pack,
			"--store",
			store,
		],
		{ nice: true },
	);
	if (command.status !== 0)
		throw new Error(`poc build ${program} failed\n${command.stderr}`);
	return {
		side: "poc",
		executable,
		reused: false,
		command: withOutputTails(command, 4096),
		text: {
			executableBytes: textSection(executable, "__text"),
			applicationBytes: pocApplicationText(store),
			attribution: "__text of the module archives the product links",
		},
	};
}

interface LegacyStamp {
	readonly sourceDigest: string;
	readonly legacyRevision: string;
	readonly executable: string;
	readonly command: CommandRecord;
}

function buildLegacy(program: Program): Built {
	const root = path.join(scratch, "legacy", program);
	const stampFile = path.join(root, "build.json");
	const digest = sourceDigest(program);
	if (existsSync(stampFile)) {
		const stamp = JSON.parse(readFileSync(stampFile, "utf8")) as LegacyStamp;
		const executable = path.join(root, stamp.executable);
		if (
			stamp.sourceDigest === digest &&
			stamp.legacyRevision === legacyRevision &&
			existsSync(executable)
		)
			return { side: "legacy", executable, reused: true, text: legacyText(executable) };
	}
	rmSync(root, { recursive: true, force: true });
	const project = path.join(root, "project");
	cpSync(path.join(sources, program), project, { recursive: true });
	const env = {
		MALIGATOR_CACHE_DIR: path.join(scratch, "legacy", "cache"),
		TMPDIR: path.join(root, "tmp"),
		MALIGATOR_CACHE_MAINTENANCE: "off",
		// The legacy controls built for this minimum OS.
		MACOSX_DEPLOYMENT_TARGET: "15.0",
	};
	mkdirSync(env.TMPDIR, { recursive: true });
	const command = runCommand(
		`legacy build ${program}`,
		[
			process.execPath,
			path.join(tree, "src", "index.ts"),
			"build",
			"main.js",
			"--verbose",
			"--production",
		],
		{ cwd: project, env, nice: true, keepOutput: 64 * 1024 * 1024 },
	);
	const reported = command.stdout.trim().split("\n").at(-1);
	const executable = reported === undefined ? undefined : path.resolve(project, reported);
	if (command.status !== 0 || executable === undefined || !existsSync(executable))
		throw new Error(`legacy build ${program} failed\n${command.stderr.slice(-4000)}`);
	const stamp: LegacyStamp = {
		sourceDigest: digest,
		legacyRevision,
		executable: path.relative(root, executable),
		command: withOutputTails(command, 16 * 1024),
	};
	writeFileSync(stampFile, `${JSON.stringify(stamp, null, "\t")}\n`);
	return {
		side: "legacy",
		executable,
		reused: false,
		command: stamp.command,
		text: legacyText(executable),
	};
}

/** Legacy production builds place every compiled JavaScript function in `__mal_js`. */
function legacyText(executable: string): TextSize {
	return {
		executableBytes:
			textSection(executable, "__text") + textSection(executable, "__mal_js"),
		applicationBytes: textSection(executable, "__mal_js"),
		attribution: "__TEXT,__mal_js; the runtime projected for the program stays in __text",
	};
}

function oracle(program: Program, built: ReadonlyArray<Built>) {
	return oracleInputs.map((input) => {
		const expected = runCommand(`node ${program} ${input}`, [
			process.execPath,
			path.join(sources, program, "main.js"),
			input,
		]);
		const actual = Object.fromEntries(
			built.map((side) => {
				const record = runCommand(`${side.side} ${program} ${input}`, [
					side.executable,
					input,
				]);
				return [
					side.side,
					{
						status: record.status,
						stdout: record.stdout,
						matches:
							record.status === expected.status && record.stdout === expected.stdout,
					},
				];
			}),
		);
		return {
			input,
			expected: { status: expected.status, stdout: expected.stdout },
			actual,
		};
	});
}

/** Fields of `/usr/bin/time -l`: whole seconds to centiseconds, counters exact. */
function timeReport(stderr: string) {
	const number = (pattern: RegExp) => {
		const match = pattern.exec(stderr);
		return match ? Number(match[1]) : Number.NaN;
	};
	return {
		userS: number(/([\d.]+) user/m),
		sysS: number(/([\d.]+) sys/m),
		maxResidentBytes: number(/^\s*(\d+)\s+maximum resident set size/m),
		peakFootprintBytes: number(/^\s*(\d+)\s+peak memory footprint/m),
		instructionsRetired: number(/^\s*(\d+)\s+instructions retired/m),
		cyclesElapsed: number(/^\s*(\d+)\s+cycles elapsed/m),
	};
}

type Timing = ReturnType<typeof timeReport> & { readonly wallMs: number };

function timedRun(built: Built): Timing {
	const record = runCommand(
		`timed ${built.side}`,
		["/usr/bin/time", "-l", built.executable, String(size)],
		{ nice: true },
	);
	if (record.status !== 0)
		throw new Error(`${built.executable} exited ${String(record.status)}`);
	return { wallMs: record.wallMs, ...timeReport(record.stderr) };
}

const metrics = ["wallMs", "cyclesElapsed", "instructionsRetired"] as const;

function summarize(baseline: ReadonlyArray<Timing>, candidate: ReadonlyArray<Timing>) {
	return Object.fromEntries(
		metrics.map((metric) => {
			const left = baseline.map((run) => run[metric]);
			const right = candidate.map((run) => run[metric]);
			const summary = pairedSummary(left, right);
			return [
				metric,
				{
					...summary,
					baselineMedian: median(left),
					candidateMedian: median(right),
					medianDeltaPercent: (summary.medianDelta / median(left)) * 100,
				},
			];
		}),
	);
}

/** Alternating pairs; the order flips every pair so drift does not favour one side. */
function alternate(baseline: Built, candidate: Built) {
	const left: Array<Timing> = [];
	const right: Array<Timing> = [];
	for (let pair = 0; pair < pairs; pair++) {
		if (pair % 2 === 0) {
			left.push(timedRun(baseline));
			right.push(timedRun(candidate));
		} else {
			right.push(timedRun(candidate));
			left.push(timedRun(baseline));
		}
	}
	return { baseline: left, candidate: right, summary: summarize(left, right) };
}

function gcStats(stderr: string): Record<string, number> {
	const line = stderr.split("\n").find((entry) => entry.startsWith("[gc-stats] "));
	if (line === undefined) return {};
	const fields: Record<string, number> = {};
	for (const field of line.slice("[gc-stats] ".length).split(" ")) {
		const [key, value] = field.split("=");
		if (key !== undefined && value !== undefined && Number.isFinite(Number(value)))
			fields[key] = Number(value);
	}
	return fields;
}

function censusTotal(stderr: string): Record<string, number> {
	const totals = stderr
		.split("\n")
		.filter((line) => line.startsWith("[heap-census] ") && line.includes(" total "));
	const last = totals.at(-1);
	if (last === undefined) return {};
	return Object.fromEntries(
		[...last.matchAll(/(\w+)=(\d+)/g)].map((match) => [match[1]!, Number(match[2])]),
	);
}

const gcFields = [
	"allocated_bytes",
	"collections",
	"minor",
	"major",
	"peak_live_bytes",
	"promoted_bytes",
	"total_ms",
	"max_pause_ms",
] as const;

function allocationRun(built: Built) {
	const record = runCommand(`stats ${built.side}`, [built.executable, String(size)], {
		env: statsEnvironment,
		nice: true,
	});
	const gc = gcStats(record.stderr);
	return {
		status: record.status,
		gc: Object.fromEntries(gcFields.map((field) => [field, gc[field] ?? Number.NaN])),
		census: censusTotal(record.stderr),
		// Production runtimes compile the counters out; their absence is a finding.
		perfStatsLines: record.stderr
			.split("\n")
			.filter((line) => line.length > 0 && !/^\[(gc-stats|heap-census)\]/.test(line))
			.length,
	};
}

/**
 * Allocation comparison against identical-run noise: a difference inside the
 * larger side's run-to-run spread is noise; one outside it is a change.
 */
function compareAllocations(
	legacy: ReadonlyArray<ReturnType<typeof allocationRun>>,
	poc: ReadonlyArray<ReturnType<typeof allocationRun>>,
) {
	const series = (runs: typeof legacy) =>
		runs.map((run) => run.gc.allocated_bytes ?? Number.NaN);
	const spread = (values: ReadonlyArray<number>) =>
		Math.max(...values) - Math.min(...values);
	const left = series(legacy);
	const right = series(poc);
	const noise = Math.max(spread(left), spread(right));
	const delta = median(right) - median(left);
	return {
		legacyMedianBytes: median(left),
		pocMedianBytes: median(right),
		deltaBytes: delta,
		noiseBytes: noise,
		verdict:
			Math.abs(delta) <= noise
				? "within noise"
				: delta > 0
					? "poc allocates more"
					: "poc allocates less",
	};
}

const pack = preparePack();
const results = [];
let failures = 0;
for (const program of programs) {
	const legacy = buildLegacy(program);
	const poc = buildPoc(program, pack);
	const sides = [legacy, poc];
	const outputs = oracle(program, sides);
	const matches = outputs.every((row) =>
		Object.values(row.actual).every((side) => side.matches),
	);
	if (!matches) failures++;
	const entry: Record<string, unknown> = {
		program,
		sourceDigest: sourceDigest(program),
		size,
		builds: sides.map(({ side, reused, command, text, executable }) => ({
			side,
			reused,
			executable: path.relative(repositoryRoot, executable),
			command,
			text,
		})),
		outputs,
		matches,
	};
	if (!buildOnly && matches) {
		for (const side of sides) timedRun(side);
		const noise = { legacy: alternate(legacy, legacy), poc: alternate(poc, poc) };
		const comparison = alternate(legacy, poc);
		const allocations = {
			legacy: Array.from({ length: allocationRuns }, () => allocationRun(legacy)),
			poc: Array.from({ length: allocationRuns }, () => allocationRun(poc)),
		};
		entry.noise = noise;
		entry.comparison = comparison;
		entry.allocations = {
			...allocations,
			compared: compareAllocations(allocations.legacy, allocations.poc),
		};
		const wall = comparison.summary.wallMs!;
		process.stdout.write(
			`${program}: legacy ${wall.baselineMedian.toFixed(1)} ms, poc ${wall.candidateMedian.toFixed(1)} ms, ` +
				`delta ${wall.medianDelta.toFixed(1)} ms [${wall.low.toFixed(1)}, ${wall.high.toFixed(1)}], ` +
				`text ${legacy.text.applicationBytes} -> ${poc.text.applicationBytes} bytes\n`,
		);
	} else {
		process.stdout.write(`${program}: outputs match Node ${String(matches)}\n`);
	}
	results.push(entry);
}
if (!buildOnly) {
	writeResult(
		captureRunManifest(
			"output",
			{ legacyRevision, size, pairs, allocationRuns },
			{ pack },
		),
		{ programs: results },
	);
}
process.exitCode = failures === 0 ? 0 : 1;
