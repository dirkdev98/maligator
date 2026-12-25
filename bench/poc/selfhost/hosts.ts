// Usage: nice -n 15 node bench/poc/selfhost/hosts.ts [--smoke] [--pairs n] [--series name] [--pack pack.json] [--native-driver exe] [--workloads startup,wide,compiler,large,express,prettier,markdown] [--slots 1,2,4,8,auto] [--cases off,full,unchanged,recovery,edit,watch,public]
import assert from "node:assert/strict";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { sha256 } from "../../../src/store/store.ts";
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
import { DEFAULT_GRAPH, writeGraph } from "../scaling/graph.ts";
import {
	cli,
	driverPath,
	epochNow,
	median,
	percentile,
	resolvePack,
	storedHead,
	WatchProcess,
} from "../scaling/harness.ts";
import type { TraceDocument } from "../scaling/harness.ts";
import { expressControl } from "./hosts-express.ts";
import {
	estimateMatrix,
	generationIdentity,
	generationSource,
	interval,
	publicSlot,
	ratioSummary,
	shaFile,
	treeIdentity,
} from "./matrix.ts";

const cases = [
	"off",
	"full",
	"unchanged",
	"recovery",
	"edit",
	"watch",
	"public",
] as const;
const workloads = [
	"startup",
	"wide",
	"compiler",
	"large",
	"express",
	"prettier",
	"markdown",
] as const;
const hosts = ["node", "native"] as const;
type Host = (typeof hosts)[number] | "control";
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
		"native-driver-sha256": { type: "string" },
		generations: { type: "string" },
		"application-input": { type: "string" },
		"compiler-input": { type: "string" },
		"compiler-input-revision": { type: "string" },
		"prettier-input": { type: "string" },
		"node-control": { type: "string" },
		"node-control-revision": { type: "string" },
		"control-pack": { type: "string" },
		"control-driver": { type: "string" },
		results: { type: "string" },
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
		"--compiler-input <dir> freezes the compiler and large workloads, its driver and its public CLI. --application-input <dir> freezes Express and Markdown. --prettier-input <dir> holds the Prettier workload: prettier-cli.mjs beside its node_modules. --node-control <dir> adds a pinned Node driver. --control-pack <pack.json> is the pack that control revision needs when its ABI differs. --control-driver <exe> runs the control as the native driver built from that tree. Supply their revisions with --compiler-input-revision and --node-control-revision or .maligator-revision files.\n" +
			"--native-driver-sha256 <hex> or --generations <file> verifies the supplied driver against generation C. --results <dir> sets the result directory.\n" +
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
	values.workloads ??
		(smoke
			? "startup,compiler"
			: workloads
					.filter((name) => name !== "prettier" || values["prettier-input"] !== undefined)
					.join(",")),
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
const applicationRoot = realpathSync(values["application-input"] ?? repositoryRoot);
const compilerInputRoot = realpathSync(values["compiler-input"] ?? repositoryRoot);
const prettierRoot =
	values["prettier-input"] === undefined
		? undefined
		: realpathSync(values["prettier-input"]);
assert(
	prettierRoot !== undefined || !selectedWorkloads.includes("prettier"),
	"The prettier workload needs --prettier-input",
);
const controlRoot =
	values["node-control"] === undefined ? undefined : realpathSync(values["node-control"]);
const controlCli =
	controlRoot === undefined ? undefined : path.join(controlRoot, "src/driver/cli.ts");
const controlDriver =
	values["control-driver"] === undefined
		? undefined
		: realpathSync(values["control-driver"]);
assert(
	controlCli !== undefined ||
		(controlDriver === undefined && values["control-pack"] === undefined),
	"--control-driver and --control-pack describe the tree of --node-control",
);
const arms: ReadonlyArray<Host> = controlCli ? [...hosts, "control"] : hosts;
const compilerInput = {
	mode: values["compiler-input"] === undefined ? "current-tree" : "fixed",
	...treeIdentity(
		compilerInputRoot,
		values["compiler-input-revision"] ??
			(values["compiler-input"] === undefined ? values.revision : undefined),
		true,
	),
};
const applicationInput = {
	directory: applicationRoot,
	lockfileSha256: shaFile(path.join(applicationRoot, "package-lock.json")),
};
const prettier =
	prettierRoot === undefined
		? null
		: {
				directory: prettierRoot,
				manifestSha256: shaFile(
					path.join(prettierRoot, "node_modules/prettier/package.json"),
				),
				entrySha256: shaFile(path.join(prettierRoot, "prettier-cli.mjs")),
			};
const nodeControl =
	controlRoot === undefined
		? null
		: treeIdentity(controlRoot, values["node-control-revision"]);
if (controlCli)
	assert(existsSync(controlCli), `Missing Node control driver: ${controlCli}`);
for (const identity of [compilerInput, nodeControl]) {
	if (identity && identity.directory !== repositoryRoot)
		assert(
			identity.revision !== "unknown",
			`Supply the revision for ${identity.directory} with a revision flag or .maligator-revision`,
		);
}
const nativeIdentity = generationIdentity(
	values.generations,
	values["native-driver-sha256"],
);
assert(
	nativeIdentity.expected === undefined || values["native-driver"],
	"Digest verification requires --native-driver",
);
assert(
	!selectedWorkloads.includes("compiler") ||
		existsSync(path.join(compilerInputRoot, "src/driver/cli.ts")),
	"Compiler input has no driver entry",
);
if (values.plan !== undefined) {
	assert.equal(values.plan, "json", "Use --plan=json");
	const selection = {
		workloads: selectedWorkloads,
		cases: selectedCases,
		slots,
		arms,
		controlPairs,
		minPairs,
		maxPairs,
		watchEdits,
	};
	process.stdout.write(
		`${JSON.stringify(
			{
				smoke,
				indicative,
				series,
				...selection,
				compilerInput,
				applicationInput,
				prettier,
				nodeControl,
				nativeDriver: { path: values["native-driver"] ?? null, ...nativeIdentity },
				publicUnavailableSlots: selectedCases.includes("public")
					? slots.filter((slot) => !publicSlot(slot))
					: [],
				duration: estimateMatrix(selection),
			},
			null,
			2,
		)}\n`,
	);
	process.exit(0);
}
const node = process.execPath;
const scratchRoot = path.resolve(
	values.scratch ?? path.join(repositoryRoot, ".cache/poc/hosts"),
);
mkdirSync(scratchRoot, { recursive: true });
const scratch = mkdtempSync(path.join(realpathSync(scratchRoot), "run-"));

class CommandFailure extends Error {
	readonly command: CommandRecord;
	constructor(command: CommandRecord) {
		super(
			`${command.label}: ${command.error ?? command.signal ?? command.status}\n${command.stderr}\n${command.stdout}`,
		);
		this.command = command;
	}
}

function checked(
	label: string,
	argv: ReadonlyArray<string>,
	options?: Parameters<typeof runCommand>[2],
) {
	const command = runCommand(label, argv, { timeoutMs: 600_000, nice: true, ...options });
	if (command.status !== 0) throw new CommandFailure(command);
	return command;
}

function osSample(command: Pick<CommandRecord, "stderr" | "wallMs">) {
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
let controlPack: string;
let executable: string;
let manifest: ReturnType<typeof captureRunManifest> | undefined;
const warnings: Array<string> = [];

function hostCommand(host: Host): ReadonlyArray<string> {
	if (host === "native") return [executable];
	if (host === "control" && controlDriver !== undefined) return [controlDriver];
	return [node, host === "control" ? controlCli! : cli];
}

function buildArgs(
	host: Host,
	run: Build,
	persist: "off" | "full",
	extra: ReadonlyArray<string> = [],
) {
	return [
		...hostCommand(host),
		"build",
		run.entry,
		"-o",
		run.output,
		"--pack",
		host === "control" ? controlPack : pack,
		"--store",
		run.store,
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
	if (kind === "edit") return { rebuilt: (c.emissions ?? 0) > 0 };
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

function readInputs(store: string) {
	const { observations, modules } = storedHead(store).head;
	for (const item of observations) {
		if (item.digest !== null)
			assert.equal(shaFile(item.path), item.digest, `Input changed: ${item.path}`);
		// Absent observations are part of the resolution contract.
		else assert(!existsSync(item.path), `Input appeared: ${item.path}`);
	}
	return {
		inputs: observations.toSorted((a, b) => a.path.localeCompare(b.path)),
		workerEntries: modules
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
	compiler: path.join(compilerInputRoot, "src/driver/cli.ts"),
	large: path.join(compilerInputRoot, "src/index.ts"),
	prettier: path.join(prettierRoot ?? "", "prettier-cli.mjs"),
	express: path.join(applicationRoot, "bench/http/express-server.cjs"),
	markdown: path.join(applicationRoot, "bench/markdown/md2html.mjs"),
};
const traceFile = path.join(scratch, "trace.json");
const prettierProbe = path.join(scratch, "prettier-probe.ts");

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

function copyInput(workload: Workload, entry: string) {
	const root = path.join(scratch, `changed-${workload}`);
	const source =
		workload === "compiler" || workload === "large"
			? compilerInputRoot
			: workload === "prettier"
				? prettierRoot!
				: applicationRoot;
	const copy = (relative: string) => {
		const to = path.join(root, relative);
		mkdirSync(path.dirname(to), { recursive: true });
		cpSync(path.join(source, relative), to, { recursive: true });
	};
	const file = {
		startup: "main.js",
		wide: "lib/m00.js",
		compiler: "src/driver/cli.ts",
		large: "src/cli.ts",
		prettier: "prettier-cli.mjs",
		express: "tests/fixtures/express-5/app.js",
		markdown: "bench/markdown/md2html.mjs",
	}[workload];
	if (workload === "startup" || workload === "wide")
		cpSync(path.dirname(entry), root, { recursive: true });
	else {
		copy("package.json");
		if (workload === "compiler" || workload === "large") {
			copy("src");
			if (existsSync(path.join(source, "contracts"))) copy("contracts");
		} else {
			copy(path.relative(source, entry));
			if (workload === "express") copy("tests/fixtures/express-5");
		}
		symlinkSync(
			realpathSync(path.join(source, "node_modules")),
			path.join(root, "node_modules"),
		);
	}
	const target = path.join(root, file);
	const original = readFileSync(target, "utf8");
	const token = {
		startup: 'greet("compiler")',
		wide: "export function sum(n) {",
		compiler: "usage:",
		large: "`Commands:",
		prettier: "await run();",
		express: '.push("handler")',
		markdown: "author: Mira Vale",
	}[workload];
	assert(original.includes(token), `No edit target in ${file}`);
	return {
		entry:
			workload === "startup"
				? target
				: workload === "wide"
					? path.join(root, path.basename(entry))
					: path.join(root, path.relative(source, entry)),
		file,
		change: (index = 1) => {
			const replacement = {
				startup: `greet("compiler ${index}")`,
				wide: `export function sum(n) {\n\tn += ${index};`,
				compiler: `usage ${index}:`,
				large: `\`Commands ${index}:`,
				prettier: `console.log(${index});\nawait run();`,
				express: `.push("handler ${index}")`,
				markdown: `author: Mira Vale ${index}`,
			}[workload];
			writeFileSync(
				target,
				original.replace(token, () => replacement),
			);
		},
		restore: () => {
			writeFileSync(target, original);
		},
	};
}

function trial(
	host: Host,
	run: Build,
	kind: BuildCase,
	expected: Product,
	mode: "timed" | "trace" | "transport",
	edit?: ReturnType<typeof copyInput>,
) {
	cleanState(run);
	edit?.restore();
	if (restart(kind)) checked(`seed ${host}`, buildArgs(host, run, "full"));
	if (kind === "recovery") rmSync(run.output);
	if (kind === "edit") edit!.change();
	const loadBefore = loadavg()[0];
	if (mode === "timed") {
		const sample = timed(`${kind} ${host}`, buildArgs(host, run, persistence(kind)));
		const observed = product(run.output);
		assert.deepEqual(
			observed,
			expected,
			`${kind} ${host}: timed output differs from clean`,
		);
		return { ...sample, product: observed, trace: undefined, checks: {}, loadBefore };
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
	const observed = product(run.output);
	assert.deepEqual(
		observed,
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
		product: observed,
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
	readonly control?: Trial;
	readonly order: ReadonlyArray<Host>;
};
type SlotSamples = {
	readonly slots: Slot;
	controlUnavailable?: string;
	readonly controls: Array<{
		host: Host;
		untraced: [Trial, Trial];
		traced: [Trial, Trial];
	}>;
	readonly timed: Array<Pair>;
	readonly traced: Array<Pair>;
};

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

type Metric = "recordsMs" | "publicationMs" | "exitMs" | "treeCpuMs" | "peakRssBytes";
type Metrics = Record<Metric, number>;
type Series = Partial<Record<Host, ReadonlyArray<Metrics>>>;
const metricNames: ReadonlyArray<Metric> = [
	"recordsMs",
	"publicationMs",
	"exitMs",
	"treeCpuMs",
	"peakRssBytes",
];
const rss = (trial: Trial) => trial.resources!.maxRssBytes ?? NaN;

function summarizeCell(
	label: string,
	slot: Slot,
	series: Series,
	one: Series,
	noise: Partial<Record<Host, Partial<Record<Metric, ReturnType<typeof interval>>>>>,
	controlUnavailable?: string,
) {
	const medians: Partial<Record<Host, Record<string, number | null>>> = {};
	const scaling: Partial<Record<Host, Record<string, ReturnType<typeof interval>>>> = {};
	const comparisons: Record<string, Record<string, ReturnType<typeof ratioSummary>>> = {};
	const format = (r: ReturnType<typeof interval>) =>
		r === null
			? "n/a"
			: `${r.median.toFixed(3)} [${r.low.toFixed(3)}, ${r.high.toFixed(3)}]`;
	process.stdout.write(`${label}  slots=${slot}\n`);
	for (const host of arms) {
		const samples = series[host];
		if (!samples?.length) continue;
		const baseline = one[host];
		medians[host] = Object.fromEntries(
			metricNames.map((metric) => {
				const value = median(samples.map((sample) => sample[metric]));
				return [metric, Number.isFinite(value) ? value : null];
			}),
		);
		scaling[host] = Object.fromEntries(
			metricNames
				.filter((metric) => metric !== "peakRssBytes")
				.map((metric) => [
					metric === "treeCpuMs" ? "treeCpuRatio" : metric.replace(/Ms$/, "Speedup"),
					baseline === undefined || samples.length !== baseline.length
						? null
						: interval(
								samples.map((sample, index) =>
									metric === "treeCpuMs"
										? sample[metric] / baseline[index]![metric]
										: baseline[index]![metric] / sample[metric],
								),
							),
				]),
		);
		const absolutes = Object.entries(medians[host])
			.map(([key, value]) => `${key}=${value?.toFixed(1) ?? "n/a"}`)
			.join(" ");
		const scale = Object.entries(scaling[host])
			.map(([key, value]) => `${key}=${value?.median.toFixed(2) ?? "n/a"}`)
			.join(" ");
		process.stdout.write(`  ${host} ${absolutes} ${scale}\n`);
	}
	if (controlUnavailable)
		process.stdout.write(`  control unavailable: ${controlUnavailable.split("\n")[0]}\n`);
	for (const [left, right] of [
		["native", "node"],
		[controlDriver === undefined ? "node" : "native", "control"],
	] as const) {
		const a = series[left];
		const b = series[right];
		if (!a?.length || !b?.length) continue;
		const metrics = Object.fromEntries(
			metricNames.map((metric) => [
				metric,
				ratioSummary(
					a.map((sample) => sample[metric]),
					b.map((sample) => sample[metric]),
					[noise[left]?.[metric] ?? null, noise[right]?.[metric] ?? null],
				),
			]),
		);
		comparisons[`${left}/${right}`] = metrics;
		const line = Object.entries(metrics)
			.map(([metric, result]) => {
				const flag =
					right === "control" && result.slower
						? result.outsideNoise && !indicative
							? " slowdown outside noise"
							: " slower"
						: "";
				return `${metric}=${format(result.ratio)}${flag}`;
			})
			.join(" ");
		process.stdout.write(`  ${left}/${right} ${line}\n`);
	}
	return { medians, scaling, comparisons, controlUnavailable };
}

function buildMetrics(timed: Trial, traced: Trial): Metrics {
	return {
		recordsMs: records(traced),
		publicationMs: publication(traced),
		exitMs: exit(timed),
		treeCpuMs: cpu(timed),
		peakRssBytes: rss(timed),
	};
}

function buildSeries(samples: SlotSamples): Series {
	return Object.fromEntries(
		arms.flatMap((host) => {
			const values = samples.timed.flatMap((pair, index) => {
				const elapsed = pair[host];
				const traced = samples.traced[index]![host];
				return elapsed && traced ? [buildMetrics(elapsed, traced)] : [];
			});
			return values.length ? [[host, values]] : [];
		}),
	);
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
	const noise = Object.fromEntries(
		arms.map((host) => {
			const controls = samples.controls.filter((control) => control.host === host);
			return [
				host,
				Object.fromEntries(
					metricNames.map((metric) => [
						metric,
						interval(
							controls.map(
								({ untraced: [a, b], traced: [c, d] }) =>
									buildMetrics(b, d)[metric] / buildMetrics(a, c)[metric],
							),
						),
					]),
				),
			];
		}),
	);
	const summary = summarizeCell(
		label,
		samples.slots,
		buildSeries(samples),
		buildSeries(one),
		noise,
		samples.controlUnavailable,
	);
	process.stdout.write(
		`  native records budget=${b4}${flagged ? "  >5% native gap" : ""}\n`,
	);
	return {
		wall,
		throughRecords,
		throughPublication: paired(samples.traced, publication),
		b4,
		flagged,
		scaling,
		stageWallDifferencesMs,
		identicalRunNoise: noise,
		summary,
	};
}

function rotate<T>(items: ReadonlyArray<T>, index: number) {
	const first = index % items.length;
	return [...items.slice(first), ...items.slice(0, first)];
}

function writeCase(name: string, data: unknown) {
	assert(manifest, "Missing run manifest");
	const encode = (value: unknown) => {
		let encoded = JSON.stringify(value);
		for (const [file, alias] of [
			[executable, "<native-driver>"],
			[pack, "<pack>"],
			[controlPack, "<control-pack>"],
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
	const directory =
		values.results === undefined
			? resultDirectory(metadata.experiment)
			: path.resolve(values.results);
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

async function compare(
	workload: Workload,
	base: Build,
	kind: BuildCase,
	graph: ReturnType<typeof audit>,
	edit?: ReturnType<typeof copyInput>,
) {
	let expected = graph.clean;
	if (kind === "edit" && edit) {
		edit.change();
		cleanState(base);
		checked("clean edited oracle", buildArgs("node", base, "off"));
		expected = product(base.output);
		edit.restore();
	}
	let controlExpected: Product | undefined;
	let controlOutput: Awaited<ReturnType<typeof programOutput>> | undefined;
	let controlFailure: string | undefined;
	if (controlCli) {
		cleanState(base);
		if (kind === "edit") edit?.change();
		try {
			checked("clean control oracle", buildArgs("control", base, "off"));
			controlExpected = product(base.output);
			controlOutput = await verifyProgram(
				workload,
				[base.output],
				await programOutput(workload, [node, base.entry]),
			);
		} catch (error) {
			if (
				!(error instanceof CommandFailure) ||
				error.command.label !== "clean control oracle"
			)
				throw error;
			controlFailure = error.message;
		} finally {
			edit?.restore();
		}
	}
	const samples = slots.map((count): SlotSamples => ({
		slots: count,
		controlUnavailable: controlFailure,
		controls: [],
		timed: [],
		traced: [],
	}));
	const sample = (host: Host, run: Build, mode: "timed" | "trace") =>
		trial(host, run, kind, host === "control" ? controlExpected! : expected, mode, edit);
	for (const set of samples) {
		const run = { ...base, slots: set.slots };
		if (controlExpected) {
			try {
				sample("control", run, "trace");
			} catch (error) {
				if (!(error instanceof CommandFailure)) throw error;
				set.controlUnavailable = error.message;
			}
		}
		for (const host of arms) {
			if (host === "control" && set.controlUnavailable) continue;
			for (let i = 0; i < controlPairs; i++) {
				set.controls.push({
					host,
					untraced: [sample(host, run, "timed"), sample(host, run, "timed")],
					traced: [sample(host, run, "trace"), sample(host, run, "trace")],
				});
			}
		}
	}
	const modePair = (
		run: Build,
		order: ReadonlyArray<Host>,
		mode: "timed" | "trace",
	): Pair => {
		const observations = Object.fromEntries(
			order.map((host) => [host, sample(host, run, mode)]),
		);
		return {
			order,
			node: observations.node!,
			native: observations.native!,
			control: observations.control,
		};
	};
	for (let i = 0; i < maxPairs; i++) {
		const series = i % 2 === 0 ? samples : samples.toReversed();
		for (const set of series) {
			const run = { ...base, slots: set.slots };
			const order = rotate(
				arms.filter((host) => host !== "control" || !set.controlUnavailable),
				i,
			);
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
		controlCleanProduct: controlExpected,
		controlProgramOutput: controlOutput,
		editFile: kind === "edit" ? edit?.file : undefined,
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

async function watchReplay(workload: Workload, base: Build) {
	const edit = copyInput(workload, base.entry);
	const run = { ...base, entry: edit.entry };
	const reference = [await programOutput(workload, [node, run.entry])];
	for (let index = 1; index <= watchEdits + 1; index++) {
		edit.change(index);
		reference.push(await programOutput(workload, [node, run.entry]));
	}
	edit.restore();
	const sample = async (host: Host, slot: Slot) => {
		cleanState(run);
		edit.restore();
		const watch = new WatchProcess({
			...run,
			pack: host === "control" ? controlPack : pack,
			args: ["--placement", "development", "--persist", "full", ...workerFlags(slot)],
			...(host === "native" ? { driver: executable } : {}),
			...(host !== "control"
				? {}
				: controlDriver === undefined
					? { nodeCli: controlCli! }
					: { driver: controlDriver }),
			measureResources: true,
		});
		const started = performance.now();
		const edits = [];
		let initialProduct: Product | undefined;
		let lastProduct: Product | undefined;
		let unavailable: string | undefined;
		try {
			const initial = await watch.next((message) => message.type === "build", 0, 30_000);
			if (
				!initial &&
				host === "control" &&
				watch.exitCode !== null &&
				watch.exitCode !== 0
			) {
				unavailable = `watch exited ${watch.exitCode}: ${watch.stderr}`;
			} else {
				assert(
					initial?.ok,
					`Missing or failed initial watch build on ${host} (${slot}): ${JSON.stringify(initial)}\n${watch.stderr}`,
				);
				initialProduct = product(run.output);
				await verifyProgram(workload, [run.output], reference[0]!);
				for (let index = 1; index <= watchEdits + 1; index++) {
					const after = watch.messages.length;
					edit.change(index);
					const writtenAt = epochNow();
					const report = await watch.build(after);
					assert(
						report.ok && report.publishedAt !== undefined,
						`Watch build failed on ${host} (${slot})`,
					);
					const publicationMs = report.publishedAt - writtenAt;
					assert(publicationMs >= 0, "Watch publication preceded the completed write");
					const timings = report.timings as
						| { buildThroughRecordsMs?: number }
						| undefined;
					const recordsMs = timings?.buildThroughRecordsMs;
					assert(recordsMs !== undefined, "Watch build lacks its records mark");
					const output = await verifyProgram(workload, [run.output], reference[index]!);
					if (index > 1)
						edits.push({
							generation: report.generation,
							recordsMs,
							publicationMs,
							output,
							fullLink: (report.counters?.linkJobs ?? 0) > 0,
							rescan: report.trigger?.reason === "rescan",
						});
				}
				lastProduct = product(run.output);
			}
		} finally {
			const status = await watch.quit(10_000);
			if (!unavailable)
				assert.equal(status, 0, `Failed to stop ${host} watch: ${watch.stderr}`);
		}
		const resources = osSample({
			stderr: watch.stderr,
			wallMs: performance.now() - started,
		});
		const metrics: Metrics = {
			recordsMs: median(edits.map((sample) => sample.recordsMs)),
			publicationMs: median(edits.map((sample) => sample.publicationMs)),
			exitMs: resources.wallMs,
			treeCpuMs: resources.treeCpuMs ?? NaN,
			peakRssBytes: resources.maxRssBytes ?? NaN,
		};
		return { host, metrics, resources, initialProduct, lastProduct, edits, unavailable };
	};
	type WatchSample = Awaited<ReturnType<typeof sample>>;
	const cells = slots.map((slot) => ({
		slot,
		controlUnavailable: undefined as string | undefined,
		series: {} as Partial<Record<Host, Array<WatchSample>>>,
		controls: {} as Partial<Record<Host, Array<[WatchSample, WatchSample]>>>,
		order: [] as Array<ReadonlyArray<Host>>,
	}));
	try {
		for (const cell of cells) {
			for (const host of arms) {
				for (let i = 0; i < controlPairs; i++) {
					const first = await sample(host, cell.slot);
					if (first.unavailable) {
						cell.controlUnavailable = first.unavailable;
						break;
					}
					const second = await sample(host, cell.slot);
					if (second.unavailable) throw new Error(second.unavailable);
					(cell.controls[host] ??= []).push([first, second]);
				}
			}
		}
		for (let i = 0; i < minPairs; i++) {
			for (const cell of i % 2 === 0 ? cells : cells.toReversed()) {
				const order = rotate(
					arms.filter((host) => host !== "control" || !cell.controlUnavailable),
					i,
				);
				const completed: Array<Host> = [];
				for (const host of order) {
					const result = await sample(host, cell.slot);
					if (result.unavailable) {
						assert(
							host === "control" &&
								!cell.series.control?.length &&
								!cell.controls.control?.length,
							result.unavailable,
						);
						cell.controlUnavailable = result.unavailable;
					} else {
						(cell.series[host] ??= []).push(result);
						completed.push(host);
					}
				}
				cell.order.push(completed);
			}
		}
		const metricsOf = (cell: (typeof cells)[number]): Series =>
			Object.fromEntries(
				Object.entries(cell.series).map(([host, samples]) => [
					host,
					samples.map((result) => result.metrics),
				]),
			);
		const one = metricsOf(cells[0]!);
		const summaries = cells.map((cell) => {
			const noise = Object.fromEntries(
				Object.entries(cell.controls).map(([host, pairs]) => [
					host,
					Object.fromEntries(
						metricNames.map((metric) => [
							metric,
							interval(pairs.map(([a, b]) => b.metrics[metric] / a.metrics[metric])),
						]),
					),
				]),
			);
			return {
				slot: cell.slot,
				identicalRunNoise: noise,
				...summarizeCell(
					`${workload}-watch`,
					cell.slot,
					metricsOf(cell),
					one,
					noise,
					cell.controlUnavailable,
				),
			};
		});
		writeCase(`${workload}-watch`, {
			workload,
			watchEdits,
			editFile: edit.file,
			cells,
			summaries,
			metrics:
				"Records measure build start to records; publication measures completed write to publication. Exit, CPU and peak RSS are for the resident session including its initial build and oracle waits. Each paired sample is one session.",
		});
	} finally {
		rmSync(path.join(scratch, `changed-${workload}`), { recursive: true, force: true });
	}
}

function publicCli(workload: Workload, entry: string) {
	const root = path.join(scratch, "public");
	const store = path.join(root, "store");
	const output = path.join(root, ".cache/mal-build/production/host-matrix");
	const environment = { MALIGATOR_RUNTIME_PACK: pack, MALIGATOR_CACHE_DIR: store };
	const rows = [];
	mkdirSync(root, { recursive: true });
	const publicSlots = slots.filter(publicSlot);
	for (const persist of ["off", "full"]) {
		let expected: Product | undefined;
		for (const count of publicSlots) {
			const argv = [
				node,
				path.join(repositoryRoot, "src/index.ts"),
				"build",
				entry,
				"--name",
				"host-matrix",
				"--production",
				"--verbose",
				"--jobs",
				String(count),
			];
			if (persist !== "full") argv.push("--no-cache");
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
			const valuesOf = (runs: typeof trials) => ({
				recordsMs: null,
				publicationMs: median(
					runs.map((run) =>
						Number(/ in (\d+) ms \(/.exec(run.command.stderr)?.[1] ?? NaN),
					),
				),
				exitMs: median(runs.map((run) => run.resources.wallMs)),
				treeCpuMs: median(runs.map((run) => run.resources.treeCpuMs ?? NaN)),
				peakRssBytes: median(runs.map((run) => run.resources.maxRssBytes ?? NaN)),
			});
			const absolute = valuesOf(trials);
			const one = valuesOf(
				rows.find((row) => row.persist === persist && row.count === 1)?.trials ?? trials,
			);
			const scaling = {
				publicationSpeedup: one.publicationMs / absolute.publicationMs,
				exitSpeedup: one.exitMs / absolute.exitMs,
				treeCpuRatio: absolute.treeCpuMs / one.treeCpuMs,
			};
			rows.push({ count, persist, trials, medians: absolute, scaling });
			process.stdout.write(
				`${workload}-public  node  ${persist}  slots=${count}  ${JSON.stringify({ ...absolute, ...scaling })}\n`,
			);
		}
	}
	const unavailable = slots
		.filter((slot) => !publicSlot(slot))
		.map((slot) => ({
			slot,
			reason: "The CLI on Node starts at most three helpers",
		}));
	for (const { slot, reason } of unavailable)
		process.stdout.write(
			`${workload}-public  node  slots=${slot}  unavailable: ${reason}\n`,
		);
	writeCase(`${workload}-public`, {
		workload,
		arm: "node",
		rows,
		unavailable,
		metrics:
			"Public CLI publication is measured from build start. It does not expose a through-records mark.",
	});
}

async function programOutput(workload: Workload, command: ReadonlyArray<string>) {
	if (workload === "express") {
		const result = await expressControl(command);
		return { status: result.status, sha256: result.responseSha256 };
	}
	const argv =
		workload === "compiler" || workload === "large"
			? ["--help"]
			: workload === "prettier"
				? [prettierProbe]
				: workload === "markdown"
					? ["1"]
					: inputArgs;
	const result = checked(`${workload} output`, [...command, ...argv]);
	return { status: result.status, sha256: sha256(result.stdout) };
}

async function verifyProgram(
	workload: Workload,
	command: ReadonlyArray<string>,
	reference: Awaited<ReturnType<typeof programOutput>>,
) {
	const observed = await programOutput(workload, command);
	assert.deepEqual(
		observed,
		reference,
		`Wrong ${workload} program output: ${command.join(" ")}`,
	);
	return observed;
}

async function applicationControl(workload: Workload, run: Build) {
	const source = await programOutput(workload, [node, run.entry]);
	const result = [];
	for (const host of hosts) {
		cleanState(run);
		checked(`runnable application ${host}`, buildArgs(host, run, "off"));
		result.push({
			host,
			product: product(run.output),
			output: await verifyProgram(workload, [run.output], source),
		});
	}
	writeCase(`${workload}-application`, { source, result });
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
	executable =
		values["native-driver"] === undefined
			? driverPath(scratch, "driver")
			: path.resolve(values["native-driver"]);
	if (nativeIdentity.expected !== undefined)
		assert.equal(
			shaFile(executable),
			nativeIdentity.expected,
			"Native driver SHA-256 differs from generation C",
		);
	const packStart = performance.now();
	pack = realpathSync(path.resolve(resolvePack(values.pack)));
	controlPack =
		values["control-pack"] === undefined ? pack : realpathSync(values["control-pack"]);
	const packResolutionMs = performance.now() - packStart;
	if (nativeIdentity.generation) {
		assert.equal(
			shaFile(pack),
			nativeIdentity.generation.packSha256,
			"Runtime pack differs from the generation chain",
		);
		assert.equal(
			generationSource(repositoryRoot).sha256,
			nativeIdentity.generation.sourceSha256,
			"Candidate sources differ from the generation chain",
		);
	}
	const bootstrap: Build = {
		entry: cli,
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
			arms,
			compilerInput,
			applicationInput,
			prettier,
			nodeControl:
				nodeControl === null
					? null
					: {
							...nodeControl,
							cli: controlCli,
							driver: controlDriver === undefined ? null : product(controlDriver),
							pack: { path: controlPack, sha256: shaFile(controlPack) },
						},
			nativeDriver: {
				...nativeIdentity,
				digestCheck: nativeIdentity.expected === undefined ? "skipped" : "passed",
				product: product(executable),
				command: nativeBuild,
				supplied: nativeBuild === undefined,
			},
			nodeCompileCache: "disabled",
			gcPolicy: "default on each host with ambient MAL_* overrides cleared",
			packResolutionMs,
			lockfileSha256: shaFile(path.join(repositoryRoot, "package-lock.json")),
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
	writeFileSync(
		prettierProbe,
		"const  ports:Record<string,number> = {web:80,\n api:8080}\nexport default ports\n",
	);
	const entries = {
		startup: startupEntry(),
		wide: writeGraph(path.join(scratch, "wide"), DEFAULT_GRAPH).entry,
		...entryPaths,
	};
	for (const workload of selectedWorkloads) {
		const base: Build = {
			entry: entries[workload],
			output: path.join(scratch, "app"),
			store: path.join(scratch, "store"),
			slots: 1,
		};
		const buildCases = selectedCases.filter(
			(item): item is BuildCase => item !== "watch" && item !== "public",
		);
		if (buildCases.length) {
			const graph = audit(base);
			if (workload === "compiler")
				assert(
					graph.graph.workerEntries.includes("src/driver/worker.ts"),
					"Compiler graph lacks the native worker entry",
				);
			for (const kind of buildCases) {
				const edit =
					kind === "edit" ||
					(kind === "recovery" && (workload === "compiler" || workload === "large"))
						? copyInput(workload, base.entry)
						: undefined;
				const run = edit ? { ...base, entry: edit.entry } : base;
				try {
					await compare(workload, run, kind, edit ? audit(run) : graph, edit);
				} finally {
					if (edit)
						rmSync(path.join(scratch, `changed-${workload}`), {
							recursive: true,
							force: true,
						});
				}
			}
			await applicationControl(workload, base);
		}
		if (selectedCases.includes("watch")) await watchReplay(workload, base);
	}
	if (selectedCases.includes("public")) {
		for (const workload of selectedWorkloads) publicCli(workload, entries[workload]);
	}
	if (nativeIdentity.generation)
		assert.equal(
			generationSource(repositoryRoot).sha256,
			nativeIdentity.generation.sourceSha256,
			"Candidate sources changed during the matrix",
		);
	if (values["compiler-input"] !== undefined)
		assert.equal(
			treeIdentity(compilerInputRoot, compilerInput.revision, true).sha256,
			compilerInput.sha256,
			"Fixed compiler input changed during the matrix",
		);
	if (nodeControl)
		assert.equal(
			treeIdentity(nodeControl.directory, nodeControl.revision).sha256,
			nodeControl.sha256,
			"Node control tree changed during the matrix",
		);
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
