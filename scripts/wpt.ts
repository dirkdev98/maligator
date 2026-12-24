import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { setup as prepareRuntime } from "../tests/native/setup.ts";
import { buildWptTest, failedWptBuild, runWptTest } from "../tests/wpt/execute.ts";
import type { WptExecutionReport } from "../tests/wpt/execute.ts";
import {
	loadPinnedWptTest,
	parseWptExpectations,
	parseWptManifest,
	parseWptPolicy,
	selectWptExecutionDimensions,
	selectWptManifestEntries,
	shouldAbortWptRun,
	validateWptExpectations,
	verifyWptCheckout,
} from "../tests/wpt/harness.ts";
import type { WptExecutionKey } from "../tests/wpt/harness.ts";
import { reexecWithCleanTestEnvironment } from "./test-environment.ts";

const root = path.resolve(import.meta.dirname, "..");
const metadataRoot = path.join(root, "tests/wpt");
const externalRoot = process.env.WPT_ROOT;
const checkoutRoot = externalRoot
	? path.resolve(externalRoot)
	: path.join(metadataRoot, "fixtures/wpt");
const buildRoot = path.join(
	maligatorCacheDirectory(),
	"work",
	"wpt",
	String(process.pid),
);
const runDirectory = path.join(root, ".cache/wpt/runs", randomUUID());
const resultsPath = path.join(runDirectory, "results.json");

const requestedPaths: Array<string> = [];
const requestedModes: Array<string> = [];
const requestedBackends: Array<string> = [];
let requestedPolicy: string | undefined;
let canonical = false;
let keepArtifacts = false;
const usage =
	"usage: npm run test:wpt -- [--canonical] [--keep-artifacts] [--test <curated-path>]... [--mode normal|gc-stress]... [--backend compiled|interpreted]... [--policy bail|complete]";
for (let index = 2; index < process.argv.length; index++) {
	const option = process.argv[index];
	if (option === "-h" || option === "--help") {
		console.log(usage);
		process.exit(0);
	}
	if (option === "--canonical") {
		if (canonical) throw new Error(`--canonical may only be specified once\n${usage}`);
		canonical = true;
		continue;
	}
	if (option === "--keep-artifacts") {
		if (keepArtifacts)
			throw new Error(`--keep-artifacts may only be specified once\n${usage}`);
		keepArtifacts = true;
		continue;
	}
	const value = process.argv[index + 1];
	if (value === undefined || value.startsWith("--")) {
		throw new Error(usage);
	}
	if (option === "--test") requestedPaths.push(value);
	else if (option === "--mode") requestedModes.push(value);
	else if (option === "--backend") requestedBackends.push(value);
	else if (option === "--policy" && requestedPolicy === undefined)
		requestedPolicy = value;
	else throw new Error(usage);
	index++;
}
if (canonical) reexecWithCleanTestEnvironment("WPT_CANONICAL_CHILD");
const policy = parseWptPolicy(requestedPolicy);

const manifest = parseWptManifest(
	readFileSync(path.join(metadataRoot, "curated.json"), "utf8"),
);
const allExpectations = parseWptExpectations(
	readFileSync(path.join(metadataRoot, "expectations.json"), "utf8"),
);
validateWptExpectations(allExpectations, manifest.tests);

verifyWptCheckout(checkoutRoot, externalRoot !== undefined);
const pinnedTests = new Map(
	manifest.tests.map((entry) => [entry.path, loadPinnedWptTest(checkoutRoot, entry)]),
);
const tests = selectWptManifestEntries(manifest.tests, requestedPaths);
const dimensions = new Map(
	tests.map((entry) => [
		entry.path,
		selectWptExecutionDimensions(entry, requestedModes, requestedBackends),
	]),
);

function expectationsFor(execution: WptExecutionKey) {
	return allExpectations.filter(
		(item) =>
			item.path === execution.path &&
			item.variant === execution.variant &&
			item.backend === execution.backend &&
			item.mode === execution.mode,
	);
}

const programs = tests.flatMap((entry) => {
	const pinned = pinnedTests.get(entry.path);
	if (pinned === undefined)
		throw new Error(`missing loaded WPT source for ${entry.path}`);
	const entryDimensions = dimensions.get(entry.path) ?? [];
	return pinned.metadata.variants.flatMap((variant) =>
		[...new Set(entryDimensions.map(({ backend }) => backend))].map((backend) => ({
			entry,
			pinned,
			variant,
			backend,
			modes: entryDimensions
				.filter((dimension) => dimension.backend === backend)
				.map(({ mode }) => mode),
		})),
	);
});
const plannedExecutions = programs.reduce((total, { modes }) => total + modes.length, 0);

const progress = new CommandProgress("wpt");
progress.start(
	`${tests.length} files · ${plannedExecutions} executions · ${policy} policy`,
);
// The time limit of a build covers a program, not the runtime of a machine without one.
prepareRuntime();
const stage = "build and execute WPT selection";
progress.stage(1, 1, stage);

mkdirSync(runDirectory, { recursive: true });
if (!keepArtifacts) {
	process.once("exit", () => rmSync(buildRoot, { recursive: true, force: true }));
}
const executions: Array<WptExecutionReport> = [];
let aborted = false;
for (const [index, { entry, pinned, variant, backend, modes }] of programs.entries()) {
	const directory = path.join(buildRoot, String(index));
	try {
		progress.detail(`${entry.path} · ${variant || "default"} · ${backend} build`);
		let binary: string | undefined;
		let buildError: unknown;
		try {
			binary = buildWptTest(entry, pinned, { variant, backend, directory });
		} catch (error) {
			buildError = error;
		}
		for (const mode of modes) {
			const execution: WptExecutionKey = { path: entry.path, variant, backend, mode };
			const expectations = expectationsFor(execution);
			const report =
				binary === undefined
					? failedWptBuild(execution, buildError, expectations)
					: await runWptTest(binary, entry, pinned, execution, {
							environment: process.env,
							expectations,
						});
			executions.push(report);
			progress.progress(
				executions.length,
				plannedExecutions,
				`${entry.path} · ${backend}/${mode}`,
			);
			aborted = shouldAbortWptRun(policy, report);
			if (aborted) break;
		}
	} finally {
		if (!keepArtifacts) rmSync(directory, { recursive: true, force: true });
	}
	if (aborted) break;
}

const unexpected = executions.flatMap((execution) =>
	execution.verdicts.filter((result) => result.verdict === "UNEXPECTED"),
);
const missing = executions.flatMap((execution) => execution.missingExpectations);
const harnessErrors = executions.filter(({ harness }) => harness.status === "ERROR");
const summary = {
	plannedExecutions,
	completedExecutions: executions.length,
	executions: executions.length,
	subtests: executions.reduce((total, { results }) => total + results.length, 0),
	unexpected: unexpected.length,
	missingExpectations: missing.length,
	harnessErrors: harnessErrors.length,
};
writeFileSync(
	resultsPath,
	`${JSON.stringify(
		{
			schemaVersion: 2,
			revision: manifest.revision,
			target: "server-main",
			policy,
			complete: !aborted,
			aborted,
			executions,
			summary,
		},
		null,
		2,
	)}\n`,
);
for (const { path, variant, backend, mode, harness } of harnessErrors)
	console.log(`ERROR ${path}${variant} ${backend}/${mode}: ${harness.message}`);
for (const { path, variant, backend, mode, subtest, status, message } of unexpected)
	console.log(
		`${status} ${path}${variant} ${backend}/${mode}: ${subtest}${message === null ? "" : `: ${message}`}`,
	);
for (const { path, variant, backend, mode, subtest } of missing)
	console.log(`STALE ${path}${variant} ${backend}/${mode}: ${subtest}`);
console.log(`WPT report: ${resultsPath}`);
if (keepArtifacts) console.log(`WPT artifacts: ${buildRoot}`);
console.log(
	`WPT: ${summary.completedExecutions}/${summary.plannedExecutions} executions, ${summary.subtests} subtests, ${summary.unexpected} unexpected, ${summary.missingExpectations} stale expectations, ${summary.harnessErrors} harness errors${aborted ? " (aborted)" : ""}`,
);
if (aborted || unexpected.length > 0 || missing.length > 0 || harnessErrors.length > 0) {
	progress.stageFailed(1, 1, stage);
	progress.failed();
	process.exitCode = 1;
} else {
	progress.stagePassed(1, 1, stage, `${summary.subtests} subtests`);
	progress.complete();
}
