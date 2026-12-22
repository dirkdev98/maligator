import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { CommandProgress } from "../src/command-progress.ts";
import { compilerIdentity } from "../src/driver/identity.ts";
import { auditTest262 } from "../src/test262/audit.ts";
import { test262LoadInputIndex } from "../src/test262/cache.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { test262Checkout } from "../src/test262/files.ts";
import {
	compareTest262Rows,
	serializeTest262Inventory,
	test262Key,
	test262TransitionKind,
} from "../src/test262/inventory.ts";
import type {
	Test262Dimensions,
	Test262Measurements,
	Test262Row,
} from "../src/test262/inventory.ts";
import { test262Log } from "../src/test262/log.ts";
import { test262Owner } from "../src/test262/owners.ts";
import { prepareTest262Product } from "../src/test262/pack.ts";
import { parseTest262Policy, test262SkipReason } from "../src/test262/policy.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import { runTest262Queue } from "../src/test262/queue.ts";
import { buildTest262Reports, test262SelectionDigest } from "../src/test262/report.ts";
import type { Test262FrozenInputs } from "../src/test262/report.ts";
import { prepareTest262Scratch, startTest262Worker } from "../src/test262/run.ts";
import type { Test262RunOptions, Test262Work } from "../src/test262/run.ts";
import {
	mergeTest262Manifests,
	parseTest262Manifest,
	selectTest262ManifestFiles,
} from "../src/test262/selection.ts";
import type { Test262Input, Test262Output } from "../src/test262/types.ts";
import { test262Expectation } from "../src/test262/verdict.ts";
import type { Test262Observation } from "../src/test262/verdict.ts";
import { workerBudget, workerCount } from "../src/worker-budget.ts";
import { reexecWithCleanTestEnvironment } from "./test-environment.ts";
import { test262BaselineFromReport } from "./test262-baseline.ts";

interface Test262Arguments {
	backend?: string;
	canonical: boolean;
	corpus?: string;
	check: boolean;
	updateBaseline: boolean;
	fromReport?: string;
	acceptRegressions: Array<string>;
	baseline?: string;
	excludeManifests: Array<string>;
	filter?: string;
	manifests: Array<string>;
	measure: boolean;
	mode?: string;
	policy?: string;
	random: boolean;
	reportDirectory?: string;
	shard?: string;
	shuffle?: string;
	variant?: string;
}

const usage = `usage: node scripts/test262.ts [options]

Options:
  --canonical                  scrub ambient test dimensions
  --corpus <commit>             compare an immutable candidate corpus without updating
  --backend compiled|native    portable images (default) or native executables
  --mode normal|gc-stress
  --manifest <file>            include listed paths; repeat to union manifests
  --exclude-manifest <file>    omit listed paths; repeat to union manifests
  --filter <substring>         run matching test paths
  --variant strict|sloppy      run one language variant for diagnostics
  --check                      compare without updating the baseline (default)
  --baseline <file>            compare against an explicit baseline instead of HEAD
  --update-baseline            replace scripts/test262.json after a full canonical run
  --from-report <file>         import a complete report with --update-baseline
  --accept-regression <test>   accept one intentional regression in that import
  --policy complete|bail       complete the selection (default), or stop starting
                               cases after the first regression and record the rest
                               as NOT_RUN in an incomplete report
  --random                     run a non-baseline random sample
  --shard INDEX/COUNT          run every COUNT-th selected test starting at INDEX
  --shuffle <seed>             execute keys in a seeded random order
  --report-dir <dir>           write reports there instead of ${TEST262_METADATA.reportPath}
  --measure                    record each execution's peak RSS (Darwin)
  -h, --help                   show this help`;

function parseArguments(): Test262Arguments {
	const result: Test262Arguments = {
		canonical: false,
		check: false,
		updateBaseline: false,
		acceptRegressions: [],
		excludeManifests: [],
		manifests: [],
		measure: false,
		random: false,
		backend: undefined,
		corpus: undefined,
		mode: undefined,
		filter: undefined,
		variant: undefined,
		shard: undefined,
		shuffle: undefined,
		policy: undefined,
		reportDirectory: undefined,
		baseline: undefined,
		fromReport: undefined,
	};
	const seen = new Set<string>();
	for (let index = 2; index < process.argv.length; index++) {
		const option = process.argv[index]!;
		if (option === "-h" || option === "--help") {
			console.log(usage);
			process.exit(0);
		}
		const repeatable =
			option === "--manifest" ||
			option === "--exclude-manifest" ||
			option === "--accept-regression";
		if (!repeatable && seen.has(option)) {
			throw new Error(`${option} may only be specified once`);
		}
		seen.add(option);
		if (option === "--canonical") result.canonical = true;
		else if (option === "--check") result.check = true;
		else if (option === "--update-baseline") result.updateBaseline = true;
		else if (option === "--random") result.random = true;
		else if (option === "--measure") result.measure = true;
		else {
			const value = process.argv[++index];
			if (value === undefined || value.startsWith("--")) {
				throw new Error(`${option} requires a value\n${usage}`);
			}
			if (option === "--backend") result.backend = value;
			else if (option === "--corpus") result.corpus = value;
			else if (option === "--mode") result.mode = value;
			else if (option === "--manifest") result.manifests.push(value);
			else if (option === "--exclude-manifest") result.excludeManifests.push(value);
			else if (option === "--filter") result.filter = value;
			else if (option === "--variant") result.variant = value;
			else if (option === "--shard") result.shard = value;
			else if (option === "--shuffle") result.shuffle = value;
			else if (option === "--policy") result.policy = value;
			else if (option === "--report-dir")
				result.reportDirectory = nodePath.resolve(value);
			else if (option === "--baseline") result.baseline = nodePath.resolve(value);
			else if (option === "--from-report") result.fromReport = nodePath.resolve(value);
			else if (option === "--accept-regression") result.acceptRegressions.push(value);
			else throw new Error(`unknown option: ${option}\n${usage}`);
		}
	}
	return result;
}

const arguments_ = parseArguments();
if (arguments_.corpus !== undefined && !/^[0-9a-f]{40}$/.test(arguments_.corpus)) {
	throw new Error("--corpus requires a full pinned commit");
}
if (arguments_.check && arguments_.updateBaseline) {
	throw new Error("--check and --update-baseline are mutually exclusive");
}
if (arguments_.fromReport !== undefined && !arguments_.updateBaseline) {
	throw new Error("--from-report requires --update-baseline");
}
if (arguments_.acceptRegressions.length > 0 && arguments_.fromReport === undefined) {
	throw new Error("--accept-regression requires --from-report");
}
if (
	arguments_.updateBaseline &&
	(!arguments_.canonical ||
		arguments_.corpus !== undefined ||
		arguments_.variant !== undefined ||
		arguments_.random ||
		arguments_.shard !== undefined ||
		arguments_.filter !== undefined ||
		arguments_.manifests.length > 0 ||
		arguments_.excludeManifests.length > 0 ||
		arguments_.baseline !== undefined ||
		(arguments_.backend !== undefined && arguments_.backend !== "compiled") ||
		(arguments_.mode !== undefined && arguments_.mode !== "normal") ||
		(arguments_.policy !== undefined && arguments_.policy !== "complete"))
) {
	throw new Error(
		"--update-baseline requires the full canonical compiled/normal corpus with complete policy and the HEAD baseline",
	);
}
const requestedBackend = arguments_.backend ?? "compiled";
if (requestedBackend !== "compiled" && requestedBackend !== "native") {
	throw new Error("--backend only supports 'compiled' (portable images) or 'native'");
}
const requestedMode = arguments_.mode ?? "normal";
if (requestedMode !== "normal" && requestedMode !== "gc-stress") {
	throw new Error(`--mode only supports 'normal' or 'gc-stress'`);
}
const shuffleSeed =
	arguments_.shuffle === undefined ? undefined : Number(arguments_.shuffle);
if (
	shuffleSeed !== undefined &&
	!(Number.isSafeInteger(shuffleSeed) && shuffleSeed >= 0)
) {
	throw new Error("--shuffle requires a non-negative integer seed");
}
if (arguments_.measure && process.platform !== "darwin") {
	throw new Error("--measure reads rusage from Darwin's /usr/bin/time -l");
}
if (
	arguments_.canonical ||
	arguments_.backend !== undefined ||
	arguments_.mode !== undefined
) {
	reexecWithCleanTestEnvironment("TEST262_CANONICAL_CHILD", {
		...(requestedMode === "gc-stress"
			? {
					MAL_GC_STRESS: "1",
					MAL_GC_VERIFY: "1",
				}
			: {}),
	});
}
const random = arguments_.random;
// Gate mode never rewrites the committed results and exits non-zero if a
// previously passing test no longer passes.
const checkMode = !arguments_.updateBaseline;
const policy = parseTest262Policy(arguments_.policy);
if (policy === "bail" && !checkMode) {
	throw new Error("--policy bail requires --check");
}
const filter = arguments_.filter;
const manifestPaths = arguments_.manifests;
const excludeManifestPaths = arguments_.excludeManifests;
/** Both variants run by default; `--variant` plans the other one as skipped. */
const onlyVariant = arguments_.variant;
if (onlyVariant !== undefined && onlyVariant !== "strict" && onlyVariant !== "sloppy") {
	throw new Error(`--variant only supports 'strict' or 'sloppy', got '${onlyVariant}'`);
}

const progress = new CommandProgress("test262");
progress.start(`${requestedBackend}/${requestedMode} · ${policy} policy`);
progress.stage(1, 2, "prepare pinned corpus");
const baselineCommit =
	arguments_.baseline === undefined
		? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
		: undefined;
const baselineText =
	arguments_.baseline === undefined
		? execFileSync("git", ["show", `${baselineCommit}:${TEST262_METADATA.outputFile}`], {
				encoding: "utf8",
				maxBuffer: 32 * 1024 * 1024,
			})
		: readFileSync(arguments_.baseline, "utf8");
const baselineIdentity = {
	...(baselineCommit === undefined ? {} : { commit: baselineCommit }),
	path:
		arguments_.baseline === undefined
			? TEST262_METADATA.outputFile
			: nodePath.basename(arguments_.baseline),
	digest: createHash("sha256").update(baselineText).digest("hex"),
};
const previousOutput = JSON.parse(baselineText) as Test262Output;
if (
	previousOutput === null ||
	typeof previousOutput !== "object" ||
	typeof previousOutput.sha !== "string" ||
	previousOutput.results === null ||
	typeof previousOutput.results !== "object" ||
	Array.isArray(previousOutput.results) ||
	Object.keys(previousOutput.results).length === 0 ||
	Object.values(previousOutput.results).some(
		(result) => !["PASSED", "SKIPPED", "FAILED"].includes(result),
	)
) {
	throw new Error(
		"invalid Test262 baseline: expected a corpus revision and nonempty PASSED/SKIPPED/FAILED results",
	);
}
test262Log(
	`Baseline: ${baselineCommit ?? arguments_.baseline} (${baselineIdentity.digest.slice(0, 12)})`,
);
const corpusRevision = arguments_.corpus ?? TEST262_METADATA.revision;
if (previousOutput.sha !== corpusRevision) {
	const message = `Test262 baseline is ${previousOutput.sha}; selected corpus is ${corpusRevision}`;
	if (checkMode && arguments_.corpus === undefined) throw new Error(message);
	test262Log(`${message}. Comparing per-test results before migration.`);
}

const corpus = test262Checkout({ revision: corpusRevision });
TEST262_METADATA.path = corpus.path;
TEST262_METADATA.revision = corpus.revision;
const inputIndex = test262LoadInputIndex(corpus);
progress.stagePassed(
	1,
	2,
	"prepare pinned corpus",
	`${corpus.revision.slice(0, 12)} · input index ${inputIndex.cache}`,
);

if (arguments_.fromReport !== undefined) {
	const output = test262BaselineFromReport(
		JSON.parse(readFileSync(arguments_.fromReport, "utf8")),
		{
			revision: corpus.revision,
			tree: corpus.tree,
			paths: new Set(inputIndex.files.map((file) => file.path)),
		},
		previousOutput,
		baselineIdentity.digest,
		new Set(arguments_.acceptRegressions),
	);
	writeFileSync(TEST262_METADATA.outputFile, JSON.stringify(output, null, 2));
	test262Log(`Imported complete report into ${TEST262_METADATA.outputFile}.`);
	progress.complete();
	process.exit(0);
}

let selection: ReadonlyArray<Test262Input> = inputIndex.files;
const includeManifest =
	manifestPaths.length > 0
		? mergeTest262Manifests(
				manifestPaths.map((manifestPath) =>
					parseTest262Manifest(readFileSync(manifestPath, "utf-8")),
				),
			)
		: undefined;
const excludeManifest =
	excludeManifestPaths.length > 0
		? mergeTest262Manifests(
				excludeManifestPaths.map((manifestPath) =>
					parseTest262Manifest(readFileSync(manifestPath, "utf-8")),
				),
			)
		: undefined;
selection = selectTest262ManifestFiles(selection, includeManifest, excludeManifest);
if (filter) {
	selection = selection.filter((file) => file.path.includes(filter));
	test262Log(`Filtered to ${selection.length} files matching '${filter}'.`);
}
if (manifestPaths.length > 0) {
	test262Log(
		`Manifest${manifestPaths.length === 1 ? "" : "s"} ${manifestPaths.map((manifestPath) => nodePath.basename(manifestPath)).join(", ")}: ${selection.length}/${includeManifest?.size ?? 0} files.`,
	);
}
if (excludeManifestPaths.length > 0) {
	test262Log(
		`Excluded ${excludeManifest?.size ?? 0} files from ${excludeManifestPaths.map((manifestPath) => nodePath.basename(manifestPath)).join(", ")}; ${selection.length} remain.`,
	);
}
if (random) {
	selection = selection.filter(() => Math.random() < 0.05);
	test262Log(`Sampled ${selection.length} files.`);
}
const unsharded = {
	files: selection.length,
	digest: test262SelectionDigest(selection.map(({ path }) => path)),
};
let shard: { index: number; count: number; selectedTests: number } | undefined;
const shardMatch =
	arguments_.shard === undefined ? undefined : /^(\d+)\/(\d+)$/.exec(arguments_.shard);
if (arguments_.shard !== undefined) {
	const index = Number(shardMatch?.[1]);
	const count = Number(shardMatch?.[2]);
	if (
		!(
			Number.isSafeInteger(index) &&
			Number.isSafeInteger(count) &&
			count >= 1 &&
			index >= 1 &&
			index <= count
		)
	)
		throw new Error("--shard requires INDEX/COUNT with 1 <= INDEX <= COUNT");
	shard = { index, count, selectedTests: selection.length };
	// Interleaving keeps each shard's mix of directories, and therefore its cost, even.
	selection = selection.filter((_file, position) => position % count === index - 1);
	test262Log(`Shard ${index}/${count}: ${selection.length} files.`);
}
if (selection.length === 0) {
	throw new Error("Test262 selection is empty");
}

const dimensions: Test262Dimensions = {
	corpus: corpus.revision,
	backend: requestedBackend,
	mode: requestedMode,
	policy,
};

interface PlannedKey {
	readonly file: Test262Input;
	readonly variant: Test262Variant;
	readonly goal: "script" | "module";
	readonly key: string;
	readonly skip?: string;
}

const plan: Array<PlannedKey> = selection.flatMap((file) =>
	(["strict", "sloppy"] as const).map((variant) => {
		const goal = file.frontmatter.flags?.includes("module") ? "module" : "script";
		const skip =
			onlyVariant !== undefined && variant !== onlyVariant
				? `variant: --variant ${onlyVariant}`
				: test262SkipReason(file, variant);
		return {
			file,
			variant,
			goal,
			key: test262Key(dimensions, file.path, variant, goal),
			...(skip === undefined ? {} : { skip }),
		};
	}),
);
const executable = plan.filter(({ skip }) => skip === undefined);

const selectionDigest = createHash("sha256");
for (const { path } of selection) selectionDigest.update(path).update("\0");
const partial =
	random ||
	filter !== undefined ||
	includeManifest !== undefined ||
	excludeManifest !== undefined ||
	shard !== undefined ||
	onlyVariant !== undefined;
const suffix = partial ? `-selection-${selectionDigest.digest("hex").slice(0, 16)}` : "";
const reportDirectory =
	arguments_.reportDirectory ?? nodePath.resolve(TEST262_METADATA.reportPath);
const reportName = (part: string, extension = "json") =>
	`report-${requestedBackend}-${requestedMode}-${part}${suffix}.${extension}`;

function runnerSourceDigest(): string {
	const root = nodePath.resolve(import.meta.dirname, "..");
	const files = [
		...readdirSync(nodePath.join(root, "scripts"))
			.filter((name) => /^test262.*\.ts$/.test(name))
			.map((name) => `scripts/${name}`),
		...readdirSync(nodePath.join(root, "src/test262"))
			.filter((name) => name.endsWith(".ts"))
			.map((name) => `src/test262/${name}`),
	].sort();
	const hash = createHash("sha256");
	for (const file of files)
		hash
			.update(file)
			.update("\0")
			.update(readFileSync(nodePath.join(root, file)))
			.update("\0");
	return hash.digest("hex");
}

/** A command that reruns one key alone, with the dimensions that produced it. */
function reproducer(path: string, variant: Test262Variant): string {
	return [
		"node scripts/test262.ts --canonical",
		`--backend ${requestedBackend}`,
		`--mode ${requestedMode}`,
		`--filter ${path}`,
		`--variant ${variant}`,
		...(arguments_.baseline === undefined
			? []
			: [`--baseline ${nodePath.relative(process.cwd(), arguments_.baseline)}`]),
		...(arguments_.corpus === undefined ? [] : [`--corpus ${arguments_.corpus}`]),
		"--check --policy complete",
	].join(" ");
}

progress.stage(2, 2, "compile and run the selection");
const prepared = prepareTest262Product(requestedBackend, () =>
	test262Log("Preparing the Test262 runtime pack."),
);
const product = requestedBackend === "native" ? "native" : "portable";
const { runner } = prepared;
const corpusRoot = realpathSync(corpus.path);
const scratch = realpathSync(mkdtempSync(nodePath.join(os.tmpdir(), "mal-test262-")));
const workers = workerCount(
	process.env.T262_COMPILE_WORKERS,
	"T262_COMPILE_WORKERS",
	workerBudget(process.env.MALIGATOR_WORKERS),
	Math.min(Math.max(1, executable.length), workerBudget(process.env.MALIGATOR_WORKERS)),
);
const runDeadlineMs =
	requestedMode === "gc-stress"
		? TEST262_METADATA.gcStressRunTimeoutMs
		: TEST262_METADATA.runTimeoutMs;
const frozen: Test262FrozenInputs = {
	corpus: { revision: corpus.revision, tree: corpus.tree },
	baseline: baselineIdentity,
	runner: {
		revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
		sourceDigest: runnerSourceDigest(),
	},
	compiler: { identity: compilerIdentity() },
	host: {
		platform: process.platform,
		arch: process.arch,
		cpu: os.cpus()[0]?.model ?? "unknown",
		cores: os.availableParallelism(),
		memoryBytes: os.totalmem(),
		os: os.release(),
		node: process.version,
	},
	pack: {
		identity: prepared.packIdentity,
		target: prepared.target,
		realms: true,
		runtimeCompiler: true,
	},
	policy: {
		policy,
		product,
		compileDeadlineMs: TEST262_METADATA.compileTimeoutMs,
		runDeadlineMs,
		workers,
		...(shuffleSeed === undefined ? {} : { shuffleSeed }),
		measure: arguments_.measure,
	},
};
const runOptions: Test262RunOptions = {
	corpus: corpusRoot,
	scratch,
	pack: prepared.packJson,
	...(runner === undefined ? {} : { runner }),
	product,
	timeoutMs: runDeadlineMs,
	measure: arguments_.measure,
};
// Each key builds in its own directory, so no two cases share an entry, an output or
// a product key, and no case's build depends on which cases its worker ran before.
const planned = new Map<Test262Work, PlannedKey>(
	executable.map((entry) => [
		{
			file: entry.file,
			variant: entry.variant,
			directory: nodePath.join(
				scratch,
				"cases",
				createHash("sha256").update(entry.key).digest("hex").slice(0, 20),
			),
		},
		entry,
	]),
);

function row(
	entry: PlannedKey,
	observation: Test262Observation,
	extra: Pick<Test262Row, "attempts" | "measurements"> = {},
): Test262Row {
	const { file, variant, goal, key } = entry;
	const owned =
		observation.layer === undefined ||
		observation.layer === "skip" ||
		observation.layer === "unknown"
			? undefined
			: test262Owner({
					layer: observation.layer,
					path: file.path,
					expectedPhase: test262Expectation(file).phase,
					...(file.frontmatter.features === undefined
						? {}
						: { features: file.frontmatter.features }),
					...(file.frontmatter.flags === undefined
						? {}
						: { flags: file.frontmatter.flags }),
				});
	const previous = previousOutput.results[file.path];
	return {
		key,
		...dimensions,
		path: file.path,
		strictness: variant,
		goal,
		verdict: observation.verdict,
		...(previous === undefined ? {} : { previous }),
		...(observation.layer === undefined ? {} : { layer: observation.layer }),
		...(owned === undefined ? {} : { owner: owned.owner }),
		expected: test262Expectation(file),
		...(observation.actual === undefined ? {} : { actual: observation.actual }),
		...(observation.reason === undefined ? {} : { reason: observation.reason }),
		...(entry.skip === undefined ? {} : { skipReason: entry.skip }),
		...(observation.diagnostic === undefined
			? {}
			: { diagnostic: observation.diagnostic.slice(0, 4096) }),
		...(observation.stderr === undefined ? {} : { stderr: observation.stderr }),
		...(observation.exitCode === undefined ? {} : { exitCode: observation.exitCode }),
		reproducer: reproducer(file.path, variant),
		...(owned === undefined ? {} : { nextProof: owned.nextProof }),
		...extra,
	};
}

const started = performance.now();
const rows: Array<Test262Row> = plan
	.filter(({ skip }) => skip !== undefined)
	.map((planned) => row(planned, { verdict: "SKIPPED", layer: "skip" }));
let regressionsSeen = 0;
let processed = 0;
try {
	prepareTest262Scratch(corpusRoot, scratch);
	const { results, notRun } = await runTest262Queue<Test262Work, Test262Measurements>({
		items: [...planned.keys()],
		participants: workers,
		compileDeadlineMs: TEST262_METADATA.compileTimeoutMs,
		start: () => startTest262Worker(runOptions),
		...(shuffleSeed === undefined ? {} : { shuffleSeed }),
		...(policy === "bail"
			? {
					stopAfter: ({ item, observation }) =>
						previousOutput.results[item.file.path] === "PASSED" &&
						observation.verdict !== "PASSED",
				}
			: {}),
		onResult: ({ item, observation }) => {
			processed++;
			if (
				previousOutput.results[item.file.path] === "PASSED" &&
				observation.verdict !== "PASSED"
			)
				regressionsSeen++;
			if (processed % 1000 === 0)
				progress.progress(processed, executable.length, "Test262 executions");
		},
	});
	for (const result of results)
		rows.push(
			row(planned.get(result.item)!, result.observation, {
				...(result.attempts === undefined ? {} : { attempts: result.attempts }),
				...(result.measurements === undefined
					? {}
					: { measurements: result.measurements }),
			}),
		);
	for (const work of notRun)
		rows.push(
			row(planned.get(work)!, {
				verdict: "NOT_RUN",
				layer: "unknown",
				reason: "not started after a fail-fast stop",
			}),
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
const wallMs = performance.now() - started;
rows.sort(compareTest262Rows);

const code = { compiledFiles: 0, functionCount: 0, instructionCount: 0 };
for (const { measurements } of rows) {
	if (measurements?.code === undefined) continue;
	code.compiledFiles++;
	code.functionCount += measurements.code.functionCount;
	code.instructionCount += measurements.code.instructionCount;
}
mkdirSync(reportDirectory, { recursive: true });
const inventory = serializeTest262Inventory(rows);
const inventoryFile = reportName("inventory", "jsonl");
writeFileSync(nodePath.join(reportDirectory, inventoryFile), inventory.text);
const { combined, variants } = buildTest262Reports({
	...dimensions,
	rows,
	previous: previousOutput.results,
	selection: unsharded,
	...(shard === undefined ? {} : { shard }),
	code,
	inventory: { file: inventoryFile, digest: inventory.digest, rows: rows.length },
	frozen,
	runtimeOutlierThresholdMs: TEST262_METADATA.runtimeOutlierThresholdMs,
	timings: {
		wallMs,
		packMs: prepared.packMs,
		packHit: prepared.packHit,
		...(runner === undefined
			? {}
			: { runnerMs: prepared.runnerMs, runnerHit: runner.hit }),
		peakCoordinatorRssBytes: process.resourceUsage().maxRSS * 1024,
	},
});
for (const variant of ["strict", "sloppy"] as const) {
	const file = nodePath.join(reportDirectory, reportName(variant));
	writeFileSync(file, JSON.stringify(variants[variant], null, 2));
	test262Log(`Report: ${file}`);
}
const combinedFile = nodePath.join(reportDirectory, reportName("combined"));
writeFileSync(combinedFile, JSON.stringify(combined, null, 2));
test262Log(`Report: ${combinedFile}`);
test262Log(`Inventory: ${nodePath.join(reportDirectory, inventoryFile)}`);
const { counts } = combined;
test262Log(
	`Keys: ${counts.eligible} eligible, ${counts.executed} executed, ${Object.values(counts.skipped).reduce((sum, count) => sum + count, 0)} skipped ${JSON.stringify(counts.skipped)}, ${counts.unknown} unknown, ${counts.aborted} aborted in ${(wallMs / 1000).toFixed(2)}s.`,
);
test262Log(`Verdicts: ${JSON.stringify(counts.verdicts)}.`);

if (!combined.complete) {
	test262Log(
		`Incomplete: ${regressionsSeen} regression(s) stopped the run; transitions are not compared.`,
	);
	process.exitCode = 1;
} else {
	const transitions = combined.transitions ?? [];
	const byKind: Record<string, number> = {};
	for (const transition of transitions) {
		const kind = test262TransitionKind(transition);
		byKind[kind] = (byKind[kind] ?? 0) + 1;
	}
	test262Log(
		`Combined: ${JSON.stringify(combined.summary)}. Transitions ${JSON.stringify(byKind)}; ${combined.legacy?.length ?? 0} baseline failure(s) still fail.`,
	);
	for (const transition of transitions
		.filter(({ from }) => from === "PASSED")
		.slice(0, 50))
		test262Log(
			`  ${test262TransitionKind(transition)} ${transition.path} [${transition.strictness ?? "-"} ${transition.layer ?? "-"} ${transition.owner ?? "-"}] ${transition.reason ?? ""}`,
		);
	// One shard cannot cover its selection, and a --variant diagnostic skips the other
	// variant on purpose; the audit of the complete set of reports checks both.
	const audit = auditTest262({
		reports: [{ report: combined, rows }],
		baseline: previousOutput.results,
	}).findings.filter(
		({ fault }) =>
			!(shard !== undefined && (fault === "missing-shard" || fault === "selection")) &&
			!(onlyVariant !== undefined && fault === "skipped-pass"),
	);
	for (const finding of audit.slice(0, 50))
		test262Log(`  audit ${finding.fault}: ${finding.message}`);
	if (audit.length > 0) process.exitCode = 1;
	const regressions = (combined.regressions ?? []).filter(
		(path) => onlyVariant === undefined || combined.results[path] === "FAILED",
	);
	if (checkMode && regressions.length > 0) process.exitCode = 1;
	// A failed audit means some verdict is not trustworthy, so it must not become the baseline.
	if (!checkMode && audit.length > 0)
		test262Log("Baseline not updated: the audit failed.");
	else if (!checkMode)
		writeFileSync(
			TEST262_METADATA.outputFile,
			JSON.stringify(
				{
					sha: corpus.revision,
					summary: combined.summary,
					skips: combined.skips,
					code: combined.code,
					results: combined.results,
				} satisfies Test262Output,
				null,
				2,
			),
		);
}

if (process.exitCode) {
	progress.stageFailed(2, 2, "compile and run the selection");
	progress.failed();
} else {
	progress.stagePassed(2, 2, "compile and run the selection");
	progress.complete();
}
