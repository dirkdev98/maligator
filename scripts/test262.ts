import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import { Worker } from "node:worker_threads";
import { prepareLinuxPack, preparePack } from "../bench/poc/pack/prepare.ts";
import { prepareRunner } from "../bench/poc/runner/prepare.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { PACK_TARGETS } from "../src/driver/pack.ts";
import { test262LoadInputIndex } from "../src/test262/cache.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { test262Checkout } from "../src/test262/files.ts";
import { test262Log } from "../src/test262/log.ts";
import {
	parseTest262Policy,
	test262FoldedRegressions,
	test262SkipReason,
} from "../src/test262/policy.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import type {
	Test262Observation,
	Test262RunOptions,
	Test262WorkerReply,
	Test262Work,
} from "../src/test262/run.ts";
import {
	mergeTest262Manifests,
	parseTest262Manifest,
	selectTest262ManifestFiles,
} from "../src/test262/selection.ts";
import type { Test262Input, Test262Output } from "../src/test262/types.ts";
import { nativeRustTarget } from "../src/toolchain.ts";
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
	mode?: string;
	policy?: string;
	random: boolean;
	shard?: string;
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
  --policy bail|complete       stop on a regression or complete the selection
  --random                     run a non-baseline random sample
  --shard INDEX/COUNT          run every COUNT-th selected test starting at INDEX
  -h, --help                   show this help`;

function parseArguments(): Test262Arguments {
	const result: Test262Arguments = {
		canonical: false,
		check: false,
		updateBaseline: false,
		acceptRegressions: [],
		excludeManifests: [],
		manifests: [],
		random: false,
		backend: undefined,
		corpus: undefined,
		mode: undefined,
		filter: undefined,
		variant: undefined,
		shard: undefined,
		policy: undefined,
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
			else if (option === "--policy") result.policy = value;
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
/** Each backend executes strict and sloppy passes. `--variant` selects one pass. */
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
	commit: baselineCommit,
	path: arguments_.baseline ?? TEST262_METADATA.outputFile,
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

type Folded = Test262Output["results"][string];

function fold({ result }: Test262Observation): Folded {
	return result === "PASSED" || result === "SKIPPED" ? result : "FAILED";
}

function summarize(results: Iterable<string>): Record<string, number> {
	const summary: Record<string, number> = {};
	for (const result of results) summary[result] = (summary[result] ?? 0) + 1;
	return summary;
}

function codeTotals(observations: Iterable<Test262Observation>) {
	const code = { compiledFiles: 0, functionCount: 0, instructionCount: 0 };
	for (const observation of observations) {
		if (!observation.code) continue;
		code.compiledFiles += observation.code.compiledFiles;
		code.functionCount += observation.code.functionCount;
		code.instructionCount += observation.code.instructionCount;
	}
	return code;
}

function failureGroups(observations: ReadonlyMap<string, Test262Observation>) {
	const groups = new Map<
		string,
		{ reason: string; count: number; samples: Array<string> }
	>();
	for (const [file, { reason }] of observations) {
		if (!reason) continue;
		const key = reason
			.split("\n")[0]!
			.replace(/«[^»]*»/g, "«»")
			.replace(/"[^"]*"/g, '"…"')
			.replace(/'[^']*'/g, "'…'")
			.replace(/-?\b(?:0x[0-9a-f]+|\d+(?:\.\d+)?)\b/gi, "N");
		const group = groups.get(key) ?? { reason: key, count: 0, samples: [] };
		group.count++;
		if (group.samples.length < 5) group.samples.push(file);
		groups.set(key, group);
	}
	return [...groups.values()].sort(
		(a, b) => b.count - a.count || a.reason.localeCompare(b.reason),
	);
}

const dimensions = {
	schemaVersion: 3,
	backend: requestedBackend,
	mode: requestedMode,
	policy,
	corpus: { revision: corpus.revision, tree: corpus.tree },
	baseline: baselineIdentity,
};

const partial =
	random ||
	filter !== undefined ||
	includeManifest !== undefined ||
	excludeManifest !== undefined ||
	shard !== undefined;
const selectionDigest = createHash("sha256");
for (const { path } of selection) selectionDigest.update(path).update("\0");
const suffix = partial ? `-selection-${selectionDigest.digest("hex").slice(0, 16)}` : "";
function report(variant: Test262Variant | "combined", fields: object): void {
	const root = TEST262_METADATA.reportPath;
	mkdirSync(root, { recursive: true });
	const file = nodePath.join(
		root,
		`report-${requestedBackend}-${requestedMode}-${variant}${suffix}.json`,
	);
	writeFileSync(file, JSON.stringify({ ...dimensions, ...fields }, null, 2));
	test262Log(`Report: ${file}`);
}

progress.stage(2, 2, "compile and run the selection");
const target = PACK_TARGETS.find(
	(supported) => supported === nativeRustTarget(process.platform, process.arch),
);
if (target === undefined)
	throw new Error(`No Test262 runtime pack for ${process.platform} ${process.arch}`);
let preparing = false;
// Tests build with `engine.eval: true`, so the pack carries the runtime compiler,
// whose private realm needs realms.
const packOptions = {
	test262: true,
	realmsEnabled: true,
	runtimeCompiler: true,
	onCommand() {
		if (preparing) return;
		preparing = true;
		test262Log("Preparing the Test262 runtime pack.");
	},
};
const { packJson } =
	target === "aarch64-apple-darwin"
		? preparePack(packOptions)
		: prepareLinuxPack({ ...packOptions, target });
const product = requestedBackend === "native" ? "native" : "portable";
const runner = product === "portable" ? prepareRunner(packJson) : undefined;
const corpusRoot = realpathSync(corpus.path);
const scratch = mkdtempSync(nodePath.join(tmpdir(), "mal-test262-"));
const workers = workerCount(
	process.env.T262_COMPILE_WORKERS,
	"T262_COMPILE_WORKERS",
	workerBudget(process.env.MALIGATOR_WORKERS),
	Math.min(selection.length, workerBudget(process.env.MALIGATOR_WORKERS)),
);
const pool: Array<Worker> = [];
const source = new URL("../src/test262/run.ts", import.meta.url);

function runCase(worker: Worker, work: Test262Work): Promise<Test262Observation> {
	return new Promise((resolve, reject) => {
		const stopListening = () => {
			worker.off("message", receive);
			worker.off("error", fail);
			worker.off("exit", exit);
		};
		const fail = (error: Error) => {
			stopListening();
			reject(error);
		};
		const exit = (code: number) =>
			fail(new Error(`Test262 worker exited with status ${code}`));
		const receive = (reply: Test262WorkerReply) => {
			stopListening();
			if ("error" in reply) reject(new Error(reply.error));
			else resolve(reply.observation);
		};
		worker.once("message", receive);
		worker.once("error", fail);
		worker.once("exit", exit);
		worker.postMessage(work);
	});
}

async function runVariant(variant: Test262Variant) {
	const started = performance.now();
	const observations = new Array<Test262Observation | undefined>(selection.length);
	let next = 0;
	let stopped = false;
	let processedTests = 0;
	const completed = await Promise.allSettled(
		pool.map((worker) =>
			runLane(worker).catch((error: unknown) => {
				stopped = true;
				throw error;
			}),
		),
	);
	async function runLane(worker: Worker) {
		while (!stopped && next < selection.length) {
			const index = next++;
			const file = selection[index]!;
			const skip = test262SkipReason(file, variant);
			if (skip) {
				observations[index] = { result: "SKIPPED" };
			} else {
				const observation = await runCase(worker, { file, variant });
				observations[index] = observation;
				if (
					policy === "bail" &&
					previousOutput.results[file.path] === "PASSED" &&
					fold(observation) === "FAILED"
				)
					stopped = true;
			}
			processedTests++;
			if (processedTests % 1000 === 0)
				progress.progress(processedTests, selection.length, `${variant} Test262`);
		}
	}
	for (const result of completed) {
		if (result.status === "rejected") throw result.reason;
	}
	const ordered = new Map<string, Test262Observation>();
	const skips: Record<string, string> = {};
	for (const [index, file] of selection.entries()) {
		const verdict = observations[index] ?? { result: "UNKNOWN" };
		ordered.set(file.path, verdict);
		if (verdict.result === "SKIPPED")
			skips[file.path] = test262SkipReason(file, variant)!;
	}
	const results = new Map(
		[...ordered].map(([file, observation]) => [file, fold(observation)]),
	);
	const regressions = [...ordered]
		.filter(
			([file, { result }]) =>
				previousOutput.results[file] === "PASSED" &&
				result !== "PASSED" &&
				result !== "SKIPPED" &&
				result !== "UNKNOWN",
		)
		.map(([file]) => file);
	const summary = summarize([...ordered.values()].map(({ result }) => result));
	const code = codeTotals(ordered.values());
	const wallMs = performance.now() - started;
	const complete = processedTests === selection.length;
	test262Log(
		`${variant}: ${JSON.stringify(summary)} in ${(wallMs / 1000).toFixed(2)}s, ${regressions.length} regression(s).`,
	);
	report(variant, {
		variant,
		complete,
		aborted: !complete,
		processedTests,
		totalTests: selection.length,
		regressions,
		summary,
		skips,
		code,
		timings: { wallMs },
		failures: failureGroups(ordered),
		diagnostics: Object.fromEntries(
			[...ordered].flatMap(([file, { diagnostic, reason }]) =>
				reason ? [[file, diagnostic ?? reason]] : [],
			),
		),
		runtimeOutliers: [...ordered].flatMap(([path, { runtimeMs }]) =>
			runtimeMs !== undefined && runtimeMs >= TEST262_METADATA.runtimeOutlierThresholdMs
				? [{ path, runtimeMs }]
				: [],
		),
		results: Object.fromEntries([...ordered].map(([file, { result }]) => [file, result])),
	});
	return { results, skips, code, stopped, regressions };
}

try {
	for (let index = 0; index < workers; index++) {
		pool.push(
			new Worker(source, {
				workerData: {
					corpus: corpusRoot,
					directory: nodePath.join(scratch, String(index)),
					store: nodePath.join(scratch, "store"),
					pack: packJson,
					runner,
					product,
					timeoutMs:
						requestedMode === "gc-stress"
							? TEST262_METADATA.gcStressRunTimeoutMs
							: TEST262_METADATA.runTimeoutMs,
				} satisfies Test262RunOptions,
			}),
		);
	}
	const first = await runVariant(onlyVariant ?? "strict");
	if (onlyVariant || first.stopped) {
		if (first.regressions.length > 0) process.exitCode = 1;
	} else {
		const sloppy = await runVariant("sloppy");
		if (sloppy.stopped) {
			process.exitCode = 1;
		} else {
			const combined = new Map<string, Folded>();
			const skips: Record<string, string> = {};
			for (const { path } of selection) {
				const a = first.results.get(path);
				const b = sloppy.results.get(path)!;
				const result = a === "FAILED" || (a === "PASSED" && b === "SKIPPED") ? a : b;
				combined.set(path, result);
				if (result === "SKIPPED")
					skips[path] = [first.skips[path], sloppy.skips[path]].join("; ");
			}
			const summary = summarize(combined.values());
			const code = {
				compiledFiles: first.code.compiledFiles + sloppy.code.compiledFiles,
				functionCount: first.code.functionCount + sloppy.code.functionCount,
				instructionCount: first.code.instructionCount + sloppy.code.instructionCount,
			};
			const regressions = test262FoldedRegressions(combined, previousOutput.results);
			const improvements = [...combined]
				.filter(
					([file, verdict]) =>
						previousOutput.results[file] === "FAILED" && verdict === "PASSED",
				)
				.map(([file]) => file);
			const results = Object.fromEntries(combined);
			report("combined", {
				complete: true,
				selectedTests: selection.length,
				...(shard ? { shard } : {}),
				summary,
				skips,
				code,
				regressions,
				improvements,
				results,
			});
			test262Log(
				`Combined: ${JSON.stringify(summary)}. ${regressions.length} regression(s), ${improvements.length} improvement(s).`,
			);
			for (const path of regressions.slice(0, 50)) test262Log(`  ${path}`);
			if (checkMode && regressions.length > 0) process.exitCode = 1;
			if (!checkMode)
				writeFileSync(
					TEST262_METADATA.outputFile,
					JSON.stringify(
						{
							sha: corpus.revision,
							summary,
							skips,
							code,
							results,
						} satisfies Test262Output,
						null,
						2,
					),
				);
		}
	}
} finally {
	await Promise.all(pool.map((worker) => worker.terminate()));
	rmSync(scratch, { recursive: true, force: true });
}

if (process.exitCode) {
	progress.stageFailed(2, 2, "compile and run the selection");
	progress.failed();
} else {
	progress.stagePassed(2, 2, "compile and run the selection");
	progress.complete();
}
