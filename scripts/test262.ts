import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import * as nodePath from "node:path";
import { CommandProgress } from "../src/command-progress.ts";
import { CompilerUnavailableError } from "../src/compiler-unavailable.ts";
import { test262LoadInputIndex } from "../src/test262/cache.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { test262Checkout } from "../src/test262/files.ts";
import { test262Log } from "../src/test262/log.ts";
import { parseTest262Policy } from "../src/test262/policy.ts";
import {
	mergeTest262Manifests,
	parseTest262Manifest,
	selectTest262ManifestFiles,
} from "../src/test262/selection.ts";
import type { Test262Input, Test262Output } from "../src/test262/types.ts";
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
  --backend compiled|interpreted|wire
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
if (
	requestedBackend !== "compiled" &&
	requestedBackend !== "interpreted" &&
	requestedBackend !== "wire"
) {
	throw new Error(`--backend only supports 'compiled', 'interpreted', or 'wire'`);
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
		...(requestedBackend === "interpreted" ? { MAL_INTERP: "1" } : {}),
		...(requestedMode === "gc-stress"
			? {
					MAL_EVAL_GC_STRESS_INTERVAL: "1000",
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
const shardMatch =
	arguments_.shard === undefined ? undefined : /^(\d+)\/(\d+)$/.exec(arguments_.shard);
if (arguments_.shard !== undefined) {
	const index = Number(shardMatch?.[1]);
	const count = Number(shardMatch?.[2]);
	if (shardMatch === null || !(count >= 1 && index >= 1 && index <= count))
		throw new Error("--shard requires INDEX/COUNT with 1 <= INDEX <= COUNT");
	// Interleaving keeps each shard's mix of directories, and therefore its cost, even.
	selection = selection.filter((_file, position) => position % count === index - 1);
	test262Log(`Shard ${index}/${count}: ${selection.length} files.`);
}
if (selection.length === 0) {
	throw new Error("Test262 selection is empty");
}

// Compiling and running the selection needs the application compiler. Rejecting
// before any work or report directory is written keeps the gate visibly incomplete.
progress.stage(2, 2, "compile and run the selection");
progress.stageFailed(2, 2, "compile and run the selection");
progress.failed();
throw new CompilerUnavailableError("the Test262 runner");
