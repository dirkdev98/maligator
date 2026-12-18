import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MaligatorBuildConfig } from "../src/build-config.ts";
import { createCacheLease } from "../src/cache-management.ts";
import { pinnedClangProfile, readClangProfilePin } from "../src/clang-profile-pins.ts";
import { requireToolchain } from "../src/toolchain.ts";
import type { PrimaryRun } from "./core-primary-trace-verify.ts";
import { readPrimaryRun, verifyPrimaryTrace } from "./core-primary-trace-verify.ts";
import { parseGcStats } from "./runtime-gap.ts";
import type { SelfCompileWorkload } from "./self-compile-workload.ts";
import {
	digestSelfCompileArtifacts,
	freezeSelfCompileInput,
	prepareSelfCompileSource,
	readFrozenSelfCompileInput,
	SELF_COMPILE_WORKLOADS,
	selfCompileEnvironment,
	selfCompileHost,
} from "./self-compile-workload.ts";
import { cleanTestEnvironment } from "./test-environment.ts";
import { verificationSourceDigest } from "./verification-source.ts";

type Workload = "compiler-app" | "app-batch" | "self-compile" | "self-compile-node";
type Revision = "baseline" | "candidate";
interface Options {
	baseline: string;
	candidate: string;
	workload: Workload;
	pairs: number;
	budgetSeconds: number;
	output: string;
	prepareOnly: boolean;
	prepared?: string;
	coreTrace: boolean;
	coreProbe: boolean;
	primaryInline: boolean;
	primaryAhead: number | undefined;
	primaryCosts: boolean;
	primaryVerifyRecords: boolean;
	primaryHelper: boolean;
	primaryDiscardEvery?: number;
	primaryDiagnose: boolean;
	freezeInput?: string;
	frozenInput?: string;
	selfCompileCase: SelfCompileWorkload;
	recordSerialOracle: boolean;
	serialOracle?: string;
	serialOnce: boolean;
	nativeDriver?: string;
	installedCompiler?: string;
	nativeCacheDir?: string;
	plan: boolean;
}
interface Sample {
	label: string;
	revision: Revision;
	wallMs: number;
	cpuMs: number;
	peakRssBytes: number;
	digest: string;
}

type SelfCompileDigests = ReturnType<typeof digestSelfCompileArtifacts>;
interface SelfCompileSample extends Sample {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	userCpuMs: number;
	systemCpuMs: number;
	retiredInstructions: number | null;
	cycles: number | null;
	gcStats: Readonly<Record<string, number>> | null;
	digests: SelfCompileDigests | null;
	primary?: PrimaryRun;
	primaryIsolation?: "serial" | "inline" | `ahead:${number}`;
	outputError?: string;
}

interface SerialOracle {
	schema: 1;
	host: "node";
	compiler: SelfCompileManifest["revisions"][Revision];
	input: { root: string; entry: string; digest: string };
	sample: SelfCompileSample;
}

interface SelfCompileManifest {
	schema: 1;
	options: Options;
	input: {
		root: string;
		entry: string;
		digest: string;
		files?: Record<string, string>;
		nodeModules: string;
		frozen?: ReturnType<typeof readFrozenSelfCompileInput>;
	};
	revisions: Record<
		Revision,
		{
			root: string;
			commit: string;
			digest: string;
			lockfile: string;
			driver: { path: string; digest: string };
			pgo: {
				pin: ReturnType<typeof readClangProfilePin>;
				path: string;
				digest: string;
			} | null;
			executable: string;
			executableDigest: string;
		}
	>;
	sameRevision: boolean;
	environment: NodeJS.ProcessEnv;
	nativeBuild: {
		configuration: MaligatorBuildConfig;
		jobs: string | null;
	} | null;
	host: ReturnType<typeof selfCompileHost>;
	toolchain: {
		node: { path: string; version: string };
		cc: ReturnType<typeof identity>["host"]["compiler"];
		zig: ReturnType<typeof identity>["host"]["zig"];
		fingerprint: string | null;
	};
	cache: {
		process: "fresh";
		frontendReuse: false;
		artifactReuse: false;
		entrypoint: "compileEntrypoint";
		nativeBuildCache: "allowed" | "not-used" | "external-driver";
		warmupsPerArm: 0 | 1;
	};
	traces: Partial<Record<Revision, { path: string; produced: boolean; probe?: string }>>;
}
interface GcResourceSample extends Sample {
	iterations: number;
	workloadDigest: string;
	oracleDigest: string;
	instrumentation: "gc-stats";
	gcStats: Readonly<Record<string, number>>;
	stderr: string;
}
interface Prepared {
	schema: 1;
	identity: ReturnType<typeof identity>;
	files: Record<string, string>;
	binaries: Record<Revision, string>;
	oracle: string;
	preparationMs: number;
}

const root = path.resolve(import.meta.dirname, "..");
const compilerWorker = path.join(root, "scripts/bench-quick-compiler.ts");
const batchFixture = path.join(root, "bench/quick/app-batch.mts");
const ROWS = 2560;
const ITERATIONS = 200;
const GC_LONG_ITERATIONS = 2000;
const APP_CONFIG = {
	outputName: "app-batch",
	engine: { eval: false, realms: false, intl: { enabled: false } },
} satisfies MaligatorBuildConfig;
const SELF_COMPILE_BUILD_CONFIG = {
	engine: { eval: false, realms: false, regexp: true, intl: { enabled: false } },
} satisfies MaligatorBuildConfig;
const HELP = `Usage: npm run bench:quick -- --baseline REF|CHECKOUT [options]

  --candidate REF|CHECKOUT   candidate source (default: current repository)
  --workload compiler-app|app-batch|self-compile|self-compile-node (default: compiler-app)
  --pairs N                  fixed alternating pairs, 1..15 (default: 3)
  --budget-seconds N         includes preparation, oracles, warmups, samples, and diagnostics (default: 300)
  --output DIRECTORY         new evidence directory (default: .cache/bench-quick/<timestamp>)
  --prepare-only             build reusable app-batch artifacts without measuring
  --prepared DIRECTORY       use matching app-batch preparation
  --core-trace               request a diagnostic primary Core trace
  --core-probe               also record a separate stale-answer probe trace on Node
  --primary-inline           run the candidate primary loop on private function stores
  --primary-ahead N          dispatch private primary attempts N turns before publication
  --primary-costs            collect per-session primary costs for both arms
  --primary-verify-records   compare each candidate input record after reconstruction
  --primary-helper           send candidate attempts to one Node worker-thread replica (experimental)
  --primary-discard-every N  rerun every nth completed private attempt
  --primary-diagnose         record every blocker each private attempt would hit
  --freeze-input DIRECTORY   prepare the shared self-compile workload set and exit
  --frozen-input DIRECTORY   use the absolute root from --freeze-input
  --self-compile-case NAME   tiny|many-independent|one-dominant|closure-heavy|self-compile
  --record-serial-oracle     write oracle.json from one uninstrumented baseline Node run
  --serial-oracle FILE       check all samples against this pre-recorded Node oracle
  --serial-once              reproduce the oracle once with the candidate driver
  --native-driver FILE       reuse an explicit native driver for one reproduction
  --installed-compiler FILE  measure the installed CLI's source-to-linked-executable build
  --native-cache-dir DIR     use an explicit Maligator cache for the installed build
  --plan=json                describe work without writing, building, or acquiring a lease

compiler-app compiles one frozen Express application graph to C using each Node-hosted
compiler directly. app-batch builds production binaries once, then runs a fixed dataset
through parsing, validation, grouping, sorting, and serialization. self-compile builds
each revision's production self-hosted compiler once, then compiles the same frozen
baseline compiler graph. All workloads use one warmup per revision. app-batch matches
one Node reference; self-compile matches each native compiler to its revision's Node-hosted
output. Compiler output may change between revisions, while compiler-app must remain
deterministic within each revision. Fresh processes are timed end to end; warmups warm
caches, not a persistent JavaScript process. No cold-start, calibration, profiling,
or adaptive extra pairs run. self-compile-node measures the same full compiler
workload on Node without building a native compiler. Git revisions are exported
as immutable sources without registering worktrees. app-batch saves ordinary timing before two separate
GC resource samples per revision at 200 and 2000 iterations, using a second Node
oracle for the longer run. Instrumented runs are excluded from performance pairs.
Exit 2 means failed or incomplete. Standalone runs provide family evidence; only the
complete configured portfolio makes an acceptance decision.
`;

function options(args: Array<string>): Options | undefined {
	if (args.includes("--help") || args.includes("-h")) {
		console.log(HELP);
		return;
	}
	const value: Options = {
		baseline: "",
		candidate: root,
		workload: "compiler-app",
		pairs: 3,
		budgetSeconds: 300,
		output: path.join(root, ".cache/bench-quick", `${Date.now()}-${process.pid}`),
		prepareOnly: false,
		prepared: undefined,
		coreTrace: false,
		coreProbe: false,
		primaryInline: false,
		primaryAhead: undefined,
		primaryCosts: false,
		primaryVerifyRecords: false,
		primaryHelper: false,
		primaryDiscardEvery: undefined,
		primaryDiagnose: false,
		freezeInput: undefined,
		frozenInput: undefined,
		selfCompileCase: "self-compile",
		recordSerialOracle: false,
		serialOracle: undefined,
		serialOnce: false,
		nativeDriver: undefined,
		installedCompiler: undefined,
		nativeCacheDir: undefined,
		plan: false,
	};
	while (args.length > 0) {
		const argument = args.shift();
		if (argument === "--plan=json") {
			value.plan = true;
			continue;
		}
		if (argument === "--prepare-only") {
			value.prepareOnly = true;
			continue;
		}
		if (argument === "--core-trace") {
			value.coreTrace = true;
			continue;
		}
		if (argument === "--primary-inline") {
			value.primaryInline = true;
			continue;
		}
		if (argument === "--primary-costs") {
			value.primaryCosts = true;
			continue;
		}
		if (argument === "--primary-verify-records") {
			value.primaryVerifyRecords = true;
			continue;
		}
		if (argument === "--primary-helper") {
			value.primaryHelper = true;
			continue;
		}
		if (argument === "--primary-diagnose") {
			value.primaryDiagnose = true;
			continue;
		}
		if (argument === "--core-probe") {
			value.coreTrace = true;
			value.coreProbe = true;
			continue;
		}
		if (argument === "--record-serial-oracle") {
			value.recordSerialOracle = true;
			value.serialOnce = true;
			continue;
		}
		if (argument === "--serial-once") {
			value.serialOnce = true;
			continue;
		}
		const next = args.shift();
		if (next === undefined || next.startsWith("--")) throw new Error(HELP);
		if (argument === "--baseline")
			value.baseline = existsSync(next) ? path.resolve(next) : next;
		else if (argument === "--candidate")
			value.candidate = existsSync(next) ? path.resolve(next) : next;
		else if (argument === "--output") value.output = path.resolve(next);
		else if (argument === "--prepared") value.prepared = path.resolve(next);
		else if (argument === "--freeze-input") value.freezeInput = path.resolve(next);
		else if (argument === "--frozen-input") value.frozenInput = path.resolve(next);
		else if (argument === "--serial-oracle") value.serialOracle = path.resolve(next);
		else if (argument === "--native-driver") value.nativeDriver = path.resolve(next);
		else if (argument === "--primary-ahead") value.primaryAhead = Number(next);
		else if (argument === "--installed-compiler")
			value.installedCompiler = path.resolve(next);
		else if (argument === "--native-cache-dir") value.nativeCacheDir = path.resolve(next);
		else if (
			argument === "--self-compile-case" &&
			Object.hasOwn(SELF_COMPILE_WORKLOADS, next)
		)
			value.selfCompileCase = next as SelfCompileWorkload;
		else if (
			argument === "--workload" &&
			(next === "compiler-app" ||
				next === "app-batch" ||
				next === "self-compile" ||
				next === "self-compile-node")
		)
			value.workload = next;
		else if (argument === "--primary-discard-every")
			value.primaryDiscardEvery = Number(next);
		else if (argument === "--pairs") value.pairs = Number(next);
		else if (argument === "--budget-seconds") value.budgetSeconds = Number(next);
		else throw new Error(`unknown option or value: ${argument} ${next}`);
	}
	if (!value.baseline) throw new Error("--baseline CHECKOUT is required");
	if (!Number.isInteger(value.pairs) || value.pairs < 1 || value.pairs > 15)
		throw new Error("--pairs must be 1..15");
	if (
		!Number.isInteger(value.budgetSeconds) ||
		value.budgetSeconds < 1 ||
		value.budgetSeconds > 86400
	)
		throw new Error("--budget-seconds must be 1..86400");
	if (
		(value.prepared !== undefined || value.prepareOnly) &&
		value.workload !== "app-batch"
	)
		throw new Error("reusable preparation requires app-batch");
	if (value.prepared !== undefined && value.prepareOnly)
		throw new Error("--prepared and --prepare-only cannot be combined");
	if (
		(value.coreTrace ||
			value.freezeInput !== undefined ||
			value.frozenInput !== undefined) &&
		!value.workload.startsWith("self-compile")
	)
		throw new Error("frozen inputs and primary traces require a self-compile workload");
	if (
		value.frozenInput === undefined &&
		(value.coreProbe ||
			value.serialOnce ||
			value.serialOracle !== undefined ||
			value.installedCompiler !== undefined ||
			value.nativeDriver !== undefined ||
			value.selfCompileCase !== "self-compile")
	)
		throw new Error(
			"serial parity, workload selection, and installed builds require --frozen-input",
		);
	if (
		value.freezeInput !== undefined &&
		(value.frozenInput !== undefined || value.coreTrace)
	)
		throw new Error("--freeze-input is a preparation-only command");
	if (value.frozenInput !== undefined) {
		const operations =
			Number(value.recordSerialOracle) +
			Number(value.serialOracle !== undefined) +
			Number(value.installedCompiler !== undefined);
		if (operations !== 1)
			throw new Error(
				"select --record-serial-oracle, --serial-oracle, or --installed-compiler",
			);
	}
	if (
		(value.recordSerialOracle || value.coreProbe) &&
		value.workload !== "self-compile-node"
	)
		throw new Error(
			"oracle capture and the stale-answer probe require self-compile-node",
		);
	if (
		value.primaryAhead !== undefined &&
		(value.primaryInline ||
			!Number.isSafeInteger(value.primaryAhead) ||
			value.primaryAhead <= 0 ||
			value.coreTrace)
	)
		throw new Error(
			"--primary-ahead needs a positive integer without --primary-inline or --core-trace",
		);
	const primaryIsolated = value.primaryInline || value.primaryAhead !== undefined;
	if (
		(primaryIsolated ||
			value.primaryCosts ||
			value.primaryVerifyRecords ||
			value.primaryDiscardEvery !== undefined) &&
		value.serialOracle === undefined
	)
		throw new Error(
			"primary isolation and cost measurements require a frozen serial oracle",
		);
	if (
		(value.primaryVerifyRecords || value.primaryDiscardEvery !== undefined) &&
		!primaryIsolated
	)
		throw new Error("record verification and forced discard require primary isolation");
	if (
		value.primaryDiagnose &&
		(!primaryIsolated ||
			!value.primaryCosts ||
			value.primaryDiscardEvery !== undefined ||
			value.coreTrace)
	)
		throw new Error(
			"--primary-diagnose requires primary isolation and --primary-costs without forced discard or --core-trace",
		);
	if (
		value.primaryDiscardEvery !== undefined &&
		(!Number.isSafeInteger(value.primaryDiscardEvery) ||
			value.primaryDiscardEvery <= 0 ||
			!value.primaryCosts ||
			value.coreTrace)
	)
		throw new Error(
			"forced discard requires a positive interval and --primary-costs without --core-trace",
		);
	if (
		value.primaryHelper &&
		(value.primaryAhead === undefined || value.workload !== "self-compile-node")
	)
		throw new Error("--primary-helper requires --primary-ahead and self-compile-node");
	if (value.nativeCacheDir !== undefined && value.installedCompiler === undefined)
		throw new Error("--native-cache-dir requires --installed-compiler");
	if (value.installedCompiler !== undefined && (value.serialOnce || value.coreTrace))
		throw new Error(
			"installed build measurement runs separately from driver reproduction and tracing",
		);
	if (
		value.nativeDriver !== undefined &&
		(value.workload !== "self-compile" || !value.serialOnce)
	)
		throw new Error("--native-driver requires a single native reproduction");
	return value;
}

function digest(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}
function save(file: string, value: unknown): void {
	writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
	renameSync(`${file}.tmp`, file);
}
function command(executable: string, args: Array<string>, cwd?: string): string {
	const result = spawnSync(executable, args, {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0)
		throw new Error(`${executable} ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}
const exportedSources = new Map<string, { commit: string; files: Array<string> }>();

export function exportSource(ref: string, destination: string): string {
	const commit = command("git", ["rev-parse", `${ref}^{commit}`], root).trim();
	mkdirSync(destination, { recursive: true });
	const archive = `${destination}.tar`;
	try {
		command("git", ["archive", "--format=tar", `--output=${archive}`, commit], root);
		command("tar", ["-xf", archive, "-C", destination]);
	} finally {
		rmSync(archive, { force: true });
	}
	const entries = command("git", ["ls-tree", "-r", "--name-only", "-z", commit], root)
		.split("\0")
		.filter(Boolean)
		.sort();
	if (
		digest(readFileSync(path.join(destination, "package-lock.json"))) !==
		digest(readFileSync(path.join(root, "package-lock.json")))
	)
		throw new Error("exported dependency lockfile differs from installed dependencies");
	symlinkSync(
		path.join(root, "node_modules"),
		path.join(destination, "node_modules"),
		"dir",
	);
	exportedSources.set(destination, { commit, files: entries });
	return destination;
}

function sourceIdentity(directory: string) {
	const exported = exportedSources.get(directory);
	if (exported !== undefined)
		return {
			commit: exported.commit,
			digest: verificationSourceDigest(directory, exported.files),
			lockfile: digest(readFileSync(path.join(directory, "package-lock.json"))),
		};
	const git = (...args: Array<string>) => command("git", args, directory);
	const commit = git("rev-parse", "HEAD");
	const hash = createHash("sha256").update(git("rev-parse", "HEAD^{tree}"));
	hash.update(git("diff", "--binary", "HEAD", "--"));
	for (const file of git("ls-files", "--others", "--exclude-standard", "-z")
		.split("\0")
		.filter(Boolean)
		.sort()) {
		const absolute = path.join(directory, file);
		hash
			.update(`${file}\0`)
			.update(
				lstatSync(absolute).isSymbolicLink()
					? readlinkSync(absolute)
					: readFileSync(absolute),
			);
	}
	return {
		commit,
		digest: hash.digest("hex"),
		lockfile: digest(readFileSync(path.join(directory, "package-lock.json"))),
	};
}
function files(directory: string, dependencyLink?: string): Record<string, string> {
	const entries: Record<string, string> = {};
	const visit = (relative: string) => {
		for (const name of readdirSync(path.join(directory, relative)).sort()) {
			if (relative === "" && (name === "manifest.json" || name === "node_modules"))
				continue;
			const file = path.join(relative, name);
			const absolute = path.join(directory, file);
			if (absolute === dependencyLink) continue;
			const stat = lstatSync(absolute);
			if (stat.isDirectory()) visit(file);
			else if (stat.isFile()) entries[file] = digest(readFileSync(absolute));
			else throw new Error(`unexpected non-file in workload or preparation: ${absolute}`);
		}
	};
	visit("");
	return entries;
}
function identity(value: Options) {
	const baseline = sourceIdentity(value.baseline);
	const candidate = sourceIdentity(value.candidate);
	const toolchain =
		value.workload === "app-batch" || value.workload === "self-compile"
			? requireToolchain({ rootDir: root })
			: undefined;
	if (baseline.lockfile !== candidate.lockfile)
		throw new Error("baseline and candidate dependency lockfiles differ");
	return {
		workload: value.workload,
		version: 3,
		baseline,
		candidate,
		harness: digest(readFileSync(import.meta.filename)),
		fixture: digest(
			readFileSync(
				value.workload === "app-batch"
					? batchFixture
					: value.workload.startsWith("self-compile")
						? path.join(value.baseline, "bench/self-compile.mts")
						: compilerWorker,
			),
		),
		host: {
			platform: process.platform,
			arch: process.arch,
			node: process.version,
			cpu: os.cpus()[0]?.model,
			parallelism: os.availableParallelism(),
			compiler: toolchain?.tools.cc ?? null,
			zig: toolchain?.tools.zig ?? null,
			rust: toolchain?.tools.rustc ?? null,
			toolchain: toolchain?.fingerprint ?? null,
		},
		build:
			value.workload === "compiler-app" || value.workload === "self-compile-node"
				? "Node-hosted JS-to-C; instrumentation off; no native build"
				: "production",
		work:
			value.workload === "app-batch"
				? {
						rows: ROWS,
						iterations: ITERATIONS,
						gcResourceIterations: [ITERATIONS, GC_LONG_ITERATIONS],
					}
				: value.workload.startsWith("self-compile")
					? { entry: "bench/self-compile.mts", input: "frozen baseline source graph" }
					: { entry: "tests/fixtures/express-5/app.js" },
	};
}

async function run(value: Options): Promise<void> {
	if (existsSync(value.output)) throw new Error(`output already exists: ${value.output}`);
	mkdirSync(value.output, { recursive: true });
	const started = performance.now();
	const deadline = started + value.budgetSeconds * 1000;
	const requestedOptions = { ...value };
	const selfCompile = value.workload.startsWith("self-compile");
	const nativeSelfCompile = value.workload === "self-compile";
	const compilerEnvironment = selfCompile
		? {
				...selfCompileEnvironment(),
				...(value.frozenInput === undefined ? {} : { MAL_SELF_COMPILE_EVIDENCE: "1" }),
			}
		: undefined;
	const revisions = ["baseline", "candidate"] as const;
	const pairs: Array<{ baseline: Sample; candidate: Sample }> = [];
	const samples: Array<Sample> = [];
	const gcResources: Array<GcResourceSample> = [];
	const gcResourceOracles: Record<number, string> = {};
	const phases: Record<string, number> = {};
	let complete = false;
	let ordinaryComplete = false;
	let gcResourcesStatus: "not-started" | "running" | "complete" | "failed" =
		"not-started";
	let gcResourcesError: string | undefined;
	let status = "running";
	let stage = "identity";
	let error: string | undefined;
	let runIdentity: ReturnType<typeof identity> | undefined;
	let prepared: Prepared | undefined;
	let inputDigest: string | undefined;
	let oracle: string | undefined;
	let serialOracle: SerialOracle | undefined;
	let frozenInput: ReturnType<typeof readFrozenSelfCompileInput> | undefined;
	let installedBuild: unknown;
	const revisionOracles: Partial<Record<Revision, string>> = {};
	const selfCompileOracles: Partial<Record<Revision, SelfCompileSample>> = {};
	const selfCompileDiagnostics: Array<SelfCompileSample> = [];
	let manifest: SelfCompileManifest | undefined;
	const saveManifest = () => save(path.join(value.output, "manifest.json"), manifest);
	let active: (() => void) | undefined;
	let interruption: string | undefined;
	const median = (values: Array<number>) => {
		const sorted = [...values].sort((a, b) => a - b);
		return (
			(sorted[Math.floor((sorted.length - 1) / 2)]! +
				sorted[Math.floor(sorted.length / 2)]!) /
			2
		);
	};
	const report = () => {
		const reductions = pairs.map(
			(pair) => 100 * (1 - pair.candidate.wallMs / pair.baseline.wallMs),
		);
		const cpuReductions = pairs.map(
			(pair) => 100 * (1 - pair.candidate.cpuMs / pair.baseline.cpuMs),
		);
		return {
			schema: 1,
			status,
			complete,
			ordinaryComplete,
			gcResourcesStatus,
			gcResourcesError,
			stage,
			error,
			options: value,
			identity: runIdentity,
			inputDigest,
			oracle,
			gcResourceOracles,
			revisionOracles,
			serialOracle,
			frozenInput,
			installedBuild,
			...(selfCompile ? { selfCompileOracles, selfCompileDiagnostics } : {}),
			elapsedMs: performance.now() - started,
			phases,
			samples,
			gcResources,
			pairs,
			preparation: {
				reused: value.prepared !== undefined,
				originalCostMs: prepared?.preparationMs,
			},
			cacheState: value.serialOnce
				? "one fresh compiler process; native driver construction is separate"
				: "fresh processes after one warmup per revision; native cache hits remain visible in build logs",
			evidence:
				value.prepareOnly || value.freezeInput !== undefined
					? "preparation only"
					: value.serialOnce || value.installedCompiler !== undefined
						? "single observation"
						: value.pairs < 2
							? "single-pair screening only; no baseline update"
							: "family evidence; portfolio completion is required for acceptance",
			summary:
				pairs.length === 0
					? null
					: {
							pairs: pairs.length,
							baselineMedianMs: median(pairs.map((pair) => pair.baseline.wallMs)),
							candidateMedianMs: median(pairs.map((pair) => pair.candidate.wallMs)),
							medianReductionPercent: median(reductions),
							pairReductionsPercent: reductions,
							baselineMedianCpuMs: median(pairs.map((pair) => pair.baseline.cpuMs)),
							candidateMedianCpuMs: median(pairs.map((pair) => pair.candidate.cpuMs)),
							medianCpuReductionPercent: median(cpuReductions),
							pairCpuReductionsPercent: cpuReductions,
							rangePercent: [Math.min(...reductions), Math.max(...reductions)],
							preliminary: pairs.length === 1,
						},
		};
	};
	const persist = () => save(path.join(value.output, "report.json"), report());
	const stop = () => {
		interruption = "interrupted";
		active?.();
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	const checkBudget = () => {
		if (interruption !== undefined) throw new Error(interruption);
		if (performance.now() >= deadline) {
			interruption = "time budget exhausted";
			throw new Error(interruption);
		}
	};
	const execute = async (
		label: string,
		executable: string,
		args: Array<string>,
		cwd: string,
		timed = false,
		extraEnv: NodeJS.ProcessEnv = {},
	) => {
		checkBudget();
		const directory = path.join(value.output, label);
		mkdirSync(directory);
		const stdout = path.join(directory, "stdout.log");
		const stderr = path.join(directory, "stderr.log");
		const timeLog = path.join(directory, "time.log");
		const out = openSync(stdout, "w");
		const err = openSync(stderr, "w");
		const recordExit = selfCompile && timed;
		console.log(`${label}: ${executable} ${args.join(" ")}`);
		const begin = performance.now();
		let exit: { exitCode: number | null; signal: NodeJS.Signals | null };
		try {
			exit = await new Promise<typeof exit>((resolve, reject) => {
				const child = spawn(
					timed ? "/usr/bin/time" : executable,
					timed
						? [
								process.platform === "darwin" ? "-l" : "-v",
								"-o",
								timeLog,
								executable,
								...args,
							]
						: args,
					{
						cwd,
						env: {
							...(recordExit ? compilerEnvironment : cleanTestEnvironment()),
							...extraEnv,
						},
						stdio: ["ignore", out, err],
						detached: true,
					},
				);
				const kill = () => {
					if (child.pid !== undefined) {
						try {
							process.kill(-child.pid, "SIGKILL");
						} catch (failure) {
							if ((failure as NodeJS.ErrnoException).code !== "ESRCH") throw failure;
						}
					}
				};
				active = kill;
				const timer = setTimeout(
					() => {
						interruption = "time budget exhausted";
						kill();
					},
					Math.max(1, deadline - performance.now()),
				);
				const done = () => {
					clearTimeout(timer);
					active = undefined;
				};
				child.once("error", (failure) => {
					done();
					reject(failure);
				});
				child.once("close", (code, signal) => {
					done();
					if (recordExit) resolve({ exitCode: code, signal });
					else if (interruption !== undefined) reject(new Error(interruption));
					else if (code !== 0)
						reject(new Error(`${label} exited ${code ?? signal}; see ${stderr}`));
					else resolve({ exitCode: code, signal });
				});
			});
		} finally {
			closeSync(out);
			closeSync(err);
		}
		const wallMs = performance.now() - begin;
		const resource = timed && existsSync(timeLog) ? readFileSync(timeLog, "utf8") : "";
		const rss =
			process.platform === "darwin"
				? resource.match(/^\s*(\d+)\s+maximum resident set size\s*$/m)?.[1]
				: resource.match(/Maximum resident set size \(kbytes\):\s*(\d+)/)?.[1];
		const cpu =
			process.platform === "darwin"
				? resource.match(/([0-9.]+)\s+user\s+([0-9.]+)\s+sys/)
				: resource.match(
						/User time \(seconds\):\s*([0-9.]+)[\s\S]*?System time \(seconds\):\s*([0-9.]+)/,
					);
		if (timed && exit.exitCode === 0 && rss === undefined)
			throw new Error(`${label} omitted peak RSS`);
		if (timed && exit.exitCode === 0 && cpu === null)
			throw new Error(`${label} omitted process CPU time`);
		const userCpuMs = Number(cpu?.[1] ?? 0) * 1000;
		const systemCpuMs = Number(cpu?.[2] ?? 0) * 1000;
		const retired = resource.match(/^\s*(\d+)\s+instructions retired\s*$/m)?.[1];
		const cycles = resource.match(/^\s*(\d+)\s+cycles elapsed\s*$/m)?.[1];
		return {
			...exit,
			wallMs,
			cpuMs: userCpuMs + systemCpuMs,
			userCpuMs,
			systemCpuMs,
			retiredInstructions: retired === undefined ? null : Number(retired),
			cycles: cycles === undefined ? null : Number(cycles),
			peakRssBytes: Number(rss ?? 0) * (process.platform === "linux" ? 1024 : 1),
			stdout,
			stderr,
		};
	};
	const inPhase = async <T>(name: string, action: () => T | Promise<T>): Promise<T> => {
		stage = name;
		persist();
		const begin = performance.now();
		try {
			return await action();
		} finally {
			phases[name] = performance.now() - begin;
			persist();
		}
	};
	let lease: ReturnType<typeof createCacheLease> | undefined;
	persist();
	try {
		if (process.platform !== "linux" && process.platform !== "darwin")
			throw new Error("quick resource measurements require Linux or macOS");
		lease = createCacheLease("bench-quick");
		if (!existsSync(value.baseline))
			value.baseline = exportSource(
				value.baseline,
				path.join(value.output, "baseline-source"),
			);
		if (value.freezeInput !== undefined) {
			frozenInput = await inPhase("freeze-input", () =>
				freezeSelfCompileInput(
					value.freezeInput!,
					value.baseline,
					sourceIdentity(value.baseline).commit,
				),
			);
			if (exportedSources.has(value.baseline))
				rmSync(value.baseline, { recursive: true, force: true });
			console.log(`frozen input: ${path.join(frozenInput.root, "manifest.json")}`);
			complete = true;
			status = stage = "complete";
			return;
		}
		if (selfCompile && requestedOptions.baseline === requestedOptions.candidate)
			value.candidate = value.baseline;
		if (!existsSync(value.candidate))
			value.candidate = exportSource(
				value.candidate,
				path.join(value.output, "candidate-source"),
			);
		runIdentity = identity(value);
		checkBudget();
		const preparation = value.prepared ?? path.join(value.output, "prepared");
		if (value.frozenInput !== undefined)
			frozenInput = readFrozenSelfCompileInput(value.frozenInput);
		const frozenRoot =
			frozenInput === undefined
				? path.join(preparation, "source")
				: path.join(frozenInput.root, "program");
		const frozenDependencies = path.join(frozenRoot, "node_modules");
		const preparationFiles = () =>
			files(preparation, selfCompile ? frozenDependencies : undefined);
		const sameRevision =
			selfCompile && isDeepStrictEqual(runIdentity.baseline, runIdentity.candidate);
		const measuredRevisions = value.serialOnce
			? ([value.recordSerialOracle ? "baseline" : "candidate"] as const)
			: sameRevision
				? (["baseline"] as const)
				: revisions;
		const diagnosticRevisions =
			(value.primaryInline || value.primaryAhead !== undefined) && !value.serialOnce
				? revisions
				: measuredRevisions;
		const nodeExecutableDigest = selfCompile
			? digest(readFileSync(process.execPath))
			: "";
		let target = path.join(preparation, "app-batch.mts");
		const input = path.join(preparation, "input.json");
		const binaries: Record<Revision, string> = { baseline: "", candidate: "" };
		await inPhase("preparation", async () => {
			if (value.prepared !== undefined) {
				prepared = JSON.parse(
					readFileSync(path.join(preparation, "manifest.json"), "utf8"),
				) as Prepared;
				if (
					prepared.schema !== 1 ||
					!isDeepStrictEqual(prepared.identity, runIdentity) ||
					!isDeepStrictEqual(prepared.files, files(preparation))
				)
					throw new Error(
						"prepared artifacts, source, workload, dependencies, or host identity do not match",
					);
				Object.assign(binaries, prepared.binaries);
				oracle = prepared.oracle;
			} else {
				mkdirSync(preparation);
				if (value.workload === "compiler-app") {
					const fixture = path.join(value.baseline, "tests/fixtures/express-5");
					cpSync(fixture, path.join(preparation, "express"), {
						recursive: true,
						filter: (file) =>
							path.basename(file) !== "node_modules" && path.basename(file) !== ".cache",
					});
					symlinkSync(
						path.join(value.baseline, "node_modules"),
						path.join(preparation, "node_modules"),
						"dir",
					);
					target = path.join(preparation, "express/app.js");
				} else {
					if (value.workload === "app-batch") copyFileSync(batchFixture, target);
					else {
						target =
							frozenInput === undefined
								? prepareSelfCompileSource(frozenRoot, value.baseline)
								: path.join(frozenRoot, frozenInput.entries[value.selfCompileCase]);
						const frozenInputs =
							frozenInput === undefined ? files(frozenRoot) : undefined;
						inputDigest = digest(JSON.stringify(frozenInput ?? frozenInputs));
						const revisionManifest = (revision: Revision) => {
							const checkout = value[sameRevision ? "baseline" : revision];
							const driver = path.join(checkout, "bench/self-compile.mts");
							return {
								...runIdentity![revision],
								root: checkout,
								driver: { path: driver, digest: digest(readFileSync(driver)) },
								pgo: null,
								executable: process.execPath,
								executableDigest: nodeExecutableDigest,
							};
						};
						manifest = {
							schema: 1,
							options: requestedOptions,
							input: {
								root: frozenRoot,
								entry: target,
								digest: inputDigest,
								files: frozenInputs,
								nodeModules: realpathSync(frozenDependencies),
								frozen: frozenInput,
							},
							revisions: {
								baseline: revisionManifest("baseline"),
								candidate: revisionManifest("candidate"),
							},
							sameRevision,
							environment: compilerEnvironment!,
							nativeBuild:
								nativeSelfCompile && value.nativeDriver === undefined
									? {
											configuration: SELF_COMPILE_BUILD_CONFIG,
											jobs: process.env.MAL_BUILD_JOBS ?? null,
										}
									: null,
							host: selfCompileHost(),
							toolchain: {
								node: { path: realpathSync(process.execPath), version: process.version },
								cc: runIdentity!.host.compiler,
								zig: runIdentity!.host.zig,
								fingerprint: runIdentity!.host.toolchain,
							},
							cache: {
								process: "fresh",
								frontendReuse: false,
								artifactReuse: false,
								entrypoint: "compileEntrypoint",
								nativeBuildCache:
									value.nativeDriver !== undefined
										? "external-driver"
										: nativeSelfCompile
											? "allowed"
											: "not-used",
								warmupsPerArm: value.serialOnce ? 0 : 1,
							},
							traces: {},
						};
						console.log(`manifest: ${path.join(value.output, "manifest.json")}`);
						saveManifest();
					}
					writeFileSync(
						path.join(preparation, "maligator.build.mts"),
						`export default ${JSON.stringify(
							value.workload === "app-batch" ? APP_CONFIG : SELF_COMPILE_BUILD_CONFIG,
						)};\n`,
					);
					if (value.workload === "app-batch") {
						writeFileSync(
							input,
							JSON.stringify(
								Array.from({ length: ROWS }, (_, id) => ({
									id,
									region: `region-${id % 7}`,
									category: `category-${(id * 13) % 11}`,
									quantity: (id % 9) + 1,
									price: ((id * 97) % 2000) + 1,
									cancelled: id % 17 === 0,
								})),
							),
						);
					}
					for (const revision of measuredRevisions) {
						if (
							value.workload === "self-compile-node" ||
							value.installedCompiler !== undefined
						)
							continue;
						if (value.nativeDriver !== undefined) {
							const entry = manifest!.revisions[revision];
							entry.executable = realpathSync(value.nativeDriver);
							entry.executableDigest = digest(readFileSync(entry.executable));
							saveManifest();
							continue;
						}
						const artifact = path.join(preparation, revision);
						// Each revision builds with the self-compile profile it pins, if any.
						const profile = nativeSelfCompile
							? pinnedClangProfile(value[revision], "self-compile")
							: undefined;
						await execute(
							`build-${revision}`,
							process.execPath,
							[
								path.join(value[revision], "src/index.ts"),
								"build",
								nativeSelfCompile
									? path.join(value[revision], "bench/self-compile.mts")
									: target,
								"--production",
								"--config",
								path.join(preparation, "maligator.build.mts"),
								"--artifact",
								artifact,
								...(profile === undefined ? [] : ["--pgo", profile]),
							],
							value[revision],
						);
						const artifactManifest = JSON.parse(
							readFileSync(path.join(artifact, "artifact.json"), "utf8"),
						) as { name: string; production: boolean };
						if (
							artifactManifest.production !== true ||
							!/^[A-Za-z0-9_.-]+$/.test(artifactManifest.name)
						)
							throw new Error("expected a production build artifact");
						binaries[revision] = path.join(revision, "bin", artifactManifest.name);
						if (manifest !== undefined) {
							const entry = manifest.revisions[revision];
							entry.executable = path.join(preparation, binaries[revision]);
							entry.executableDigest = digest(readFileSync(entry.executable));
							if (profile !== undefined) {
								entry.pgo = {
									pin: readClangProfilePin(value[revision], "self-compile"),
									path: profile,
									digest: digest(readFileSync(profile)),
								};
							}
							if (sameRevision)
								manifest.revisions[revision === "baseline" ? "candidate" : "baseline"] =
									entry;
							saveManifest();
						}
					}
				}
			}
		});
		const frozenFiles = preparationFiles();
		if (
			manifest?.input.files !== undefined &&
			!isDeepStrictEqual(manifest.input.files, files(frozenRoot))
		)
			throw new Error("frozen self-compile input changed during preparation");
		const verifyPreparation = () => {
			if (
				frozenInput !== undefined &&
				!isDeepStrictEqual(frozenInput, readFrozenSelfCompileInput(frozenInput.root))
			)
				throw new Error("frozen self-compile manifest changed during execution");
			if (
				value.nativeDriver !== undefined &&
				manifest!.revisions.candidate.executableDigest !==
					digest(readFileSync(value.nativeDriver))
			)
				throw new Error("supplied native driver changed during execution");
			if (
				!isDeepStrictEqual(frozenFiles, preparationFiles()) ||
				(manifest !== undefined &&
					manifest.input.nodeModules !== realpathSync(frozenDependencies))
			)
				throw new Error("workload or prepared artifacts changed during execution");
		};
		inputDigest ??=
			value.workload === "app-batch"
				? digest(
						JSON.stringify({
							source: digest(readFileSync(target)),
							data: digest(readFileSync(input)),
							iterations: ITERATIONS,
						}),
					)
				: digest(JSON.stringify(frozenFiles));
		if (value.installedCompiler !== undefined) {
			await inPhase("installed-build", async () => {
				const executable = realpathSync(value.installedCompiler!);
				const config = path.join(preparation, "maligator.build.mts");
				const artifact = path.join(value.output, "installed-artifact");
				const compiler = {
					path: executable,
					digest: digest(readFileSync(executable)),
					version: command(executable, ["--version"]),
				};
				const build = {
					compiler,
					configDigest: digest(readFileSync(config)),
					cache: value.nativeCacheDir ?? "default",
				};
				const args = [
					"build",
					target,
					"--production",
					"--config",
					config,
					"--artifact",
					artifact,
					...(process.env.MAL_BUILD_JOBS === undefined
						? []
						: ["--compile-concurrency", process.env.MAL_BUILD_JOBS]),
				];
				const measured = await execute(
					"installed-build",
					executable,
					args,
					path.join(value.output, "installed-build"),
					true,
					{
						MAL_SELF_COMPILE_EVIDENCE: undefined,
						MALIGATOR_CACHE_DIR: value.nativeCacheDir,
					},
				);
				installedBuild = { ...build, args, ...measured };
				if (measured.exitCode !== 0)
					throw new Error(
						`installed build exited ${measured.exitCode ?? measured.signal}; see stderr.log`,
					);
				const { name } = JSON.parse(
					readFileSync(path.join(artifact, "artifact.json"), "utf8"),
				) as { name?: string };
				if (
					name === undefined ||
					!/^[A-Za-z0-9_.-]+$/.test(name) ||
					name === "." ||
					name === ".."
				)
					throw new Error("installed build omitted an artifact executable");
				const binary = path.join(artifact, "bin", name);
				installedBuild = {
					...build,
					args,
					...measured,
					binary,
					binaryDigest: digest(readFileSync(binary)),
				};
			});
			verifyPreparation();
			complete = true;
			status = stage = "complete";
			return;
		}
		const selfCompileSample = async (
			label: string,
			revision: Revision,
			native = nativeSelfCompile,
			env: Record<string, string> = {},
		): Promise<SelfCompileSample> => {
			const entry = manifest!.revisions[revision];
			const output = path.join(value.output, label, "output");
			const isolation: NonNullable<SelfCompileSample["primaryIsolation"]> =
				revision === "candidate" && value.primaryAhead !== undefined
					? `ahead:${value.primaryAhead}`
					: revision === "candidate" && value.primaryInline
						? "inline"
						: "serial";
			const isolated = isolation !== "serial";
			const helper = isolated && value.primaryHelper;
			const { stdout, stderr, ...measured } = await execute(
				label,
				native ? entry.executable : process.execPath,
				native
					? [target, output]
					: [
							...(helper
								? [
										"--import",
										path.join(
											path.dirname(entry.driver.path),
											"primary-helper",
											"preload.mts",
										),
									]
								: []),
							entry.driver.path,
							target,
							output,
						],
				frozenInput === undefined ? (native ? preparation : entry.root) : frozenRoot,
				true,
				{
					...(value.primaryCosts ? { MAL_CORE_PRIMARY_COSTS: "1" } : {}),
					...(value.primaryCosts && native
						? { MAL_GC_STATS: "1", MAL_GC_CONTROL: "1" }
						: {}),
					...(isolated
						? {
								MAL_CORE_PRIMARY_ISOLATION: isolation,
								...(value.primaryVerifyRecords
									? { MAL_CORE_PRIMARY_VERIFY_RECORDS: "1" }
									: {}),
								...(value.primaryDiagnose ? { MAL_CORE_PRIMARY_DIAGNOSE: "1" } : {}),
								...(helper ? { MAL_CORE_PRIMARY_HELPER: "1" } : {}),
								...(value.primaryDiscardEvery === undefined
									? {}
									: {
											MAL_CORE_PRIMARY_DISCARD_EVERY: String(value.primaryDiscardEvery),
										}),
							}
						: {}),
					...env,
				},
			);
			const diagnosticText = readFileSync(stderr, "utf8");
			let digests: SelfCompileDigests | null = null;
			let primary: PrimaryRun | undefined;
			let primaryIsolation: SelfCompileSample["primaryIsolation"];
			let outputError: string | undefined;
			if (measured.exitCode === 0) {
				try {
					const driverReport = readFileSync(stdout, "utf8");
					if (frozenInput !== undefined) {
						primary = readPrimaryRun(driverReport);
						if (
							isolated ||
							value.primaryInline ||
							value.primaryAhead !== undefined ||
							value.primaryCosts
						) {
							const { primary: primaryReport, primaryCosts } = JSON.parse(
								driverReport,
							) as {
								primary?: { isolation?: string; recordsVerified?: number };
								primaryCosts?: {
									primaryNs?: number;
									allocatedBytes?: number;
									sessions?: Array<{
										stageNs?: number;
										relocateNs?: number;
										stagedOperations?: Record<string, number>;
									}>;
								};
							};
							if (primaryReport?.isolation !== isolation)
								throw new Error(
									"driver execution evidence reports the wrong primary isolation mode",
								);
							primaryIsolation = isolation;
							if (
								isolated &&
								value.primaryVerifyRecords &&
								!(primaryReport.recordsVerified! > 0)
							)
								throw new Error("driver reported no verified Core function records");
							if (
								value.primaryCosts &&
								(typeof primaryCosts?.primaryNs !== "number" ||
									(native && typeof primaryCosts.allocatedBytes !== "number") ||
									!Array.isArray(primaryCosts.sessions) ||
									primaryCosts.sessions.length === 0 ||
									(isolated &&
										primaryCosts.sessions.some(
											({ stageNs, relocateNs, stagedOperations }) =>
												typeof stageNs !== "number" ||
												typeof relocateNs !== "number" ||
												stagedOperations === undefined,
										)))
							)
								throw new Error("driver omitted primary session measurements");
						}
						if (primary.host !== (native ? "maligator" : "node"))
							throw new Error("driver execution evidence reports the wrong host");
						if (
							value.serialOnce &&
							(primary.mode !== "serial" || primary.reuse !== "forced-miss")
						)
							throw new Error(
								"serial reproduction requires serial execution and forced reuse misses",
							);
					}
					digests = digestSelfCompileArtifacts(
						output,
						driverReport,
						diagnosticText,
						[
							[output, "<output>"],
							[frozenRoot, "<input>"],
							[entry.root, "<compiler>"],
						],
						frozenInput !== undefined,
					);
				} catch (failure) {
					outputError = failure instanceof Error ? failure.message : String(failure);
				}
			}
			return {
				...measured,
				label,
				revision,
				digests,
				primary,
				primaryIsolation,
				digest: digests === null ? "" : digest(JSON.stringify(digests)),
				gcStats: parseGcStats(diagnosticText) ?? null,
				outputError,
			};
		};
		const validateSelfCompile = (
			sample: SelfCompileSample,
			reference?: SelfCompileSample,
		) => {
			if (interruption !== undefined) throw new Error(interruption);
			if (sample.exitCode !== 0)
				throw new Error(
					`${sample.label} exited ${sample.exitCode ?? sample.signal}; see stderr.log`,
				);
			if (sample.digests === null)
				throw new Error(`${sample.label}: ${sample.outputError}`);
			if (reference === undefined) return;
			const observed = sample.digests;
			const differences = (
				Object.keys(observed) as Array<keyof SelfCompileDigests>
			).filter((key) => reference.digests?.[key] !== observed[key]);
			if (sample.exitCode !== reference.exitCode || sample.signal !== reference.signal)
				throw new Error(`${sample.label} exit differs from the frozen Node oracle`);
			if (differences.length > 0) {
				throw new Error(
					`${sample.label} output differs from the ${serialOracle === undefined ? sample.revision : "serial Node"} frozen reference (${differences.join(", ")}); timing is not accepted`,
				);
			}
		};
		const sample = async (label: string, revision: Revision): Promise<Sample> => {
			const output = path.join(value.output, label, "output");
			const measured =
				value.workload === "compiler-app"
					? await execute(
							label,
							process.execPath,
							[compilerWorker, value[revision], target, output],
							value[revision],
							true,
						)
					: await execute(
							label,
							path.join(preparation, binaries[revision]),
							[input, String(ITERATIONS)],
							preparation,
							true,
						);
			return {
				label,
				revision,
				wallMs: measured.wallMs,
				cpuMs: measured.cpuMs,
				peakRssBytes: measured.peakRssBytes,
				digest:
					value.workload === "app-batch"
						? digest(readFileSync(measured.stdout))
						: digest(JSON.stringify(files(output))),
			};
		};
		const nodeBatchOracle = async (
			iterations: number,
			label: string,
		): Promise<string> => {
			const reference = await execute(
				label,
				process.execPath,
				[target, input, String(iterations)],
				preparation,
			);
			const stdout = readFileSync(reference.stdout);
			const observed = JSON.parse(stdout.toString("utf8")) as {
				rows: number;
				iterations: number;
				checksum: number;
				summary: Array<unknown>;
			};
			if (
				observed.rows !== ROWS ||
				observed.iterations !== iterations ||
				!Number.isInteger(observed.checksum) ||
				!Array.isArray(observed.summary) ||
				observed.summary.length === 0
			)
				throw new Error(`invalid Node workload oracle at ${iterations} iterations`);
			return digest(stdout);
		};
		await inPhase("oracle", async () => {
			if (oracle !== undefined) return;
			if (value.serialOracle !== undefined || value.recordSerialOracle) {
				const input = { root: frozenInput!.root, entry: target, digest: inputDigest! };
				if (value.recordSerialOracle) {
					const reference = await selfCompileSample(
						"node-oracle-baseline",
						"baseline",
						false,
					);
					validateSelfCompile(reference);
					verifyPreparation();
					serialOracle = {
						schema: 1,
						host: "node",
						input,
						compiler: manifest!.revisions.baseline,
						sample: reference,
					};
					const file = path.join(value.output, "oracle.json");
					writeFileSync(file, `${JSON.stringify(serialOracle, null, 2)}\n`, {
						flag: "wx",
					});
					console.log(`serial oracle: ${file}`);
				} else {
					serialOracle = JSON.parse(
						readFileSync(value.serialOracle!, "utf8"),
					) as SerialOracle;
					if (
						serialOracle.schema !== 1 ||
						serialOracle.host !== "node" ||
						!isDeepStrictEqual(serialOracle.input, input)
					)
						throw new Error(
							"serial Node oracle belongs to a different absolute input or workload",
						);
					validateSelfCompile(serialOracle.sample);
					if (
						serialOracle.sample.digest !==
						digest(JSON.stringify(serialOracle.sample.digests))
					)
						throw new Error("invalid serial Node oracle digest");
				}
				oracle = serialOracle.sample.digest;
				for (const revision of revisions) {
					selfCompileOracles[revision] = serialOracle.sample;
					revisionOracles[revision] = oracle;
				}
				return;
			}
			if (selfCompile) {
				for (const revision of measuredRevisions) {
					const reference = await selfCompileSample(
						`node-oracle-${revision}`,
						revision,
						false,
					);
					selfCompileOracles[revision] = reference;
					validateSelfCompile(reference);
					revisionOracles[revision] = reference.digest;
				}
				if (sameRevision) {
					selfCompileOracles.candidate = selfCompileOracles.baseline;
					revisionOracles.candidate = revisionOracles.baseline;
				}
				oracle = digest(JSON.stringify(revisionOracles));
			} else if (value.workload === "compiler-app") {
				oracle = (await sample("oracle", "baseline")).digest;
			} else {
				oracle = await nodeBatchOracle(ITERATIONS, "oracle");
			}
		});
		if (value.workload === "app-batch") gcResourceOracles[ITERATIONS] = oracle!;
		if (value.workload === "compiler-app") revisionOracles.baseline = oracle!;
		else if (value.workload === "app-batch") {
			revisionOracles.baseline = oracle!;
			revisionOracles.candidate = oracle!;
		}
		if (value.workload === "app-batch" && value.prepared === undefined) {
			prepared = {
				schema: 1,
				identity: runIdentity,
				files: files(preparation),
				binaries,
				oracle: oracle!,
				preparationMs: phases.preparation! + phases.oracle!,
			};
			save(path.join(preparation, "manifest.json"), prepared);
		}
		const checked = async (
			label: string,
			revision: Revision,
			establishRevisionOracle = false,
		) => {
			if (selfCompile) {
				const result = await selfCompileSample(label, revision);
				samples.push(result);
				persist();
				validateSelfCompile(result, selfCompileOracles[revision]);
				return result;
			}
			const result = await sample(label, revision);
			samples.push(result);
			if (revisionOracles[revision] === undefined && establishRevisionOracle)
				revisionOracles[revision] = result.digest;
			persist();
			if (result.digest !== revisionOracles[revision])
				throw new Error(
					`${label} output differs from the ${revision} frozen reference; timing is not accepted`,
				);
			return result;
		};
		if (!value.prepareOnly) {
			if (value.serialOnce) {
				await inPhase("reproduction", async () => {
					if (value.recordSerialOracle) samples.push(serialOracle!.sample);
					else await checked("serial-candidate", "candidate");
				});
			} else {
				await inPhase("warmup", async () => {
					await checked("warm-baseline", "baseline");
					await checked("warm-candidate", "candidate", value.workload === "compiler-app");
				});
				await inPhase("measurement", async () => {
					for (let index = 0; index < value.pairs; index++) {
						const order: Array<Revision> =
							index % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"];
						const results: Partial<Record<Revision, Sample>> = {};
						for (const revision of order)
							results[revision] = await checked(`pair-${index}-${revision}`, revision);
						pairs.push({
							baseline: results.baseline!,
							candidate: results.candidate!,
						});
						persist();
					}
				});
			}
			checkBudget();
			if (!isDeepStrictEqual(runIdentity, identity(value)))
				throw new Error("source or host identity changed during ordinary timing");
			verifyPreparation();
			ordinaryComplete = true;
			persist();
			save(path.join(value.output, "ordinary-report.json"), {
				...report(),
				status: "complete",
				complete: true,
				stage: "ordinary-complete",
			});
			if (nativeSelfCompile && !value.serialOnce) {
				await inPhase("self-compile-gc", async () => {
					for (const revision of diagnosticRevisions) {
						const result = await selfCompileSample(
							`gc-resource-${revision}`,
							revision,
							true,
							{
								MAL_GC_STATS: "1",
							},
						);
						selfCompileDiagnostics.push(result);
						validateSelfCompile(result, selfCompileOracles[revision]);
						if (result.gcStats?.collections === undefined)
							throw new Error(`${result.label} omitted GC collection statistics`);
					}
				});
			}
			if (value.coreTrace) {
				await inPhase("self-compile-trace", async () => {
					for (const revision of diagnosticRevisions) {
						const label = `core-trace-${revision}`;
						const probeLabel = `core-probe-${revision}`;
						const trace = {
							path: path.join(value.output, label, "primary.ndjson"),
							produced: false,
							probe: value.coreProbe
								? path.join(value.output, probeLabel, "primary.ndjson")
								: undefined,
						};
						manifest!.traces[revision] = trace;
						if (sameRevision && !value.primaryInline && value.primaryAhead === undefined)
							manifest!.traces.candidate = trace;
						saveManifest();
						const result = await selfCompileSample(label, revision, nativeSelfCompile, {
							MAL_CORE_PRIMARY_TRACE: trace.path,
						});
						selfCompileDiagnostics.push(result);
						trace.produced = existsSync(trace.path);
						saveManifest();
						validateSelfCompile(result, selfCompileOracles[revision]);
						if (frozenInput !== undefined) {
							if (!trace.produced) throw new Error(`${label} omitted its primary trace`);
							verifyPrimaryTrace(
								readFileSync(trace.path, "utf8"),
								readFileSync(path.join(value.output, label, "stdout.log"), "utf8"),
							);
						}
						if (trace.probe !== undefined) {
							const probe = await selfCompileSample(probeLabel, revision, false, {
								MAL_CORE_PRIMARY_TRACE: trace.probe,
								MAL_CORE_PRIMARY_PROBE: "1",
							});
							selfCompileDiagnostics.push(probe);
							validateSelfCompile(probe, selfCompileOracles[revision]);
							if (!existsSync(trace.probe))
								throw new Error(`${probeLabel} omitted its primary trace`);
							verifyPrimaryTrace(
								readFileSync(trace.probe, "utf8"),
								readFileSync(path.join(value.output, probeLabel, "stdout.log"), "utf8"),
							);
						}
					}
				});
			}
			if (value.workload === "app-batch") {
				gcResourcesStatus = "running";
				await inPhase("gc-resources", async () => {
					for (const iterations of [ITERATIONS, GC_LONG_ITERATIONS]) {
						if (iterations === GC_LONG_ITERATIONS)
							gcResourceOracles[iterations] = await nodeBatchOracle(
								iterations,
								`oracle-gc-${iterations}`,
							);
						const oracleDigest = gcResourceOracles[iterations]!;
						const workloadDigest = digest(
							JSON.stringify({
								source: digest(readFileSync(target)),
								data: digest(readFileSync(input)),
								iterations,
							}),
						);
						for (const revision of ["baseline", "candidate"] as const) {
							const label = `gc-resource-${iterations}-${revision}`;
							const measured = await execute(
								label,
								path.join(preparation, binaries[revision]),
								[input, String(iterations)],
								preparation,
								true,
								{ MAL_GC_STATS: "1" },
							);
							const outputDigest = digest(readFileSync(measured.stdout));
							if (outputDigest !== oracleDigest)
								throw new Error(`${label} differs from the Node oracle`);
							const gcStats = parseGcStats(readFileSync(measured.stderr, "utf8"));
							if (gcStats?.collections === undefined)
								throw new Error(`${label} omitted GC collection statistics`);
							gcResources.push({
								label,
								revision,
								iterations,
								workloadDigest,
								oracleDigest,
								instrumentation: "gc-stats",
								wallMs: measured.wallMs,
								cpuMs: measured.cpuMs,
								peakRssBytes: measured.peakRssBytes,
								digest: outputDigest,
								gcStats,
								stderr: measured.stderr,
							});
							persist();
						}
					}
				});
				gcResourcesStatus = "complete";
			}
		}
		checkBudget();
		if (!isDeepStrictEqual(runIdentity, identity(value)))
			throw new Error("source or host identity changed during the run");
		verifyPreparation();
		complete = true;
		status = "complete";
		stage = "complete";
	} catch (failure) {
		error = failure instanceof Error ? failure.message : String(failure);
		if (gcResourcesStatus === "running") {
			gcResourcesStatus = "failed";
			gcResourcesError = error;
		}
		status = interruption === undefined ? "failed" : "incomplete";
		throw failure;
	} finally {
		persist();
		lease?.release();
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
		console.log(`report: ${path.join(value.output, "report.json")}`);
	}
}

function planWork(value: Options): Array<string> {
	if (value.freezeInput !== undefined)
		return ["freeze the source, dependencies, and generated inputs at one absolute root"];
	if (value.installedCompiler !== undefined)
		return [
			"verify the frozen input",
			"time the installed compiler from source through linking",
		];
	if (value.frozenInput !== undefined) {
		return [
			`verify the frozen ${value.selfCompileCase} input`,
			...(value.nativeDriver !== undefined
				? ["reuse the explicit native driver"]
				: value.workload === "self-compile"
					? ["build a production native driver per measured revision"]
					: []),
			...(value.recordSerialOracle
				? ["record one uninstrumented Node reference as the serial oracle"]
				: value.serialOnce
					? ["check one candidate process against the frozen serial oracle"]
					: [
							"load the frozen serial oracle for every sample",
							"one warmup per revision",
							`${value.pairs} alternating pairs with output validation`,
							...(value.workload === "self-compile"
								? ["one separate native GC resource sample per distinct revision"]
								: []),
						]),
			...(value.primaryAhead === undefined
				? []
				: [`dispatch candidate primary attempts ${value.primaryAhead} turns ahead`]),
			...(value.primaryCosts
				? ["collect per-turn dispatch, validation and commit costs"]
				: []),
			...(value.coreTrace ? ["one primary Core trace per measured revision"] : []),
			...(value.coreProbe
				? ["one separate stale-answer probe per measured revision"]
				: []),
		];
	}
	return [
		value.prepared !== undefined
			? "verify matching prepared artifacts"
			: {
					"compiler-app": "freeze one Express graph; no native compiler build",
					"self-compile-node":
						"freeze the baseline compiler graph; Node-hosted compilation only",
					"app-batch": "freeze dataset and build two production binaries once",
					"self-compile":
						"freeze the baseline compiler graph and build a self-hosted compiler per distinct revision",
				}[value.workload],
		value.workload.startsWith("self-compile")
			? "revision-specific Node output oracles"
			: "output oracle",
		...(value.prepareOnly
			? []
			: [
					"one warmup per revision",
					`${value.pairs} alternating pairs with output validation`,
					...(value.workload === "app-batch"
						? [
								"save ordinary evidence before diagnostics",
								"one 2000-iteration Node oracle after timing",
								"one separate GC resource sample per revision at 200 and 2000 iterations",
							]
						: []),
					...(value.workload === "self-compile"
						? ["one separate native GC resource sample per distinct revision"]
						: []),
					...(value.coreTrace
						? ["one untimed primary Core trace request per distinct revision"]
						: []),
				]),
	];
}

if (import.meta.main) {
	try {
		const value = options(process.argv.slice(2));
		if (value?.plan)
			console.log(
				JSON.stringify(
					{
						...value,
						work: planWork(value),
						evidence:
							value.serialOnce || value.installedCompiler !== undefined
								? "single observation"
								: value.pairs < 2
									? "single-pair screening only"
									: "family evidence; portfolio completion required",
						budgetIncludesPreparation: true,
					},
					null,
					2,
				),
			);
		else if (value !== undefined) await run(value);
	} catch (failure) {
		console.error(failure instanceof Error ? failure.message : String(failure));
		process.exitCode = 2;
	}
}
