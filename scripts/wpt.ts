import { readFileSync } from "node:fs";
import * as path from "node:path";
import { CommandProgress } from "../src/command-progress.ts";
import { CompilerUnavailableError } from "../src/compiler-unavailable.ts";
import {
	loadPinnedWptTest,
	parseWptExpectations,
	parseWptManifest,
	parseWptPolicy,
	selectWptExecutionDimensions,
	selectWptManifestEntries,
	validateWptExpectations,
	verifyWptCheckout,
} from "../tests/wpt/harness.ts";
import { reexecWithCleanTestEnvironment } from "./test-environment.ts";

const root = path.resolve(import.meta.dirname, "..");
const metadataRoot = path.join(root, "tests/wpt");
const externalRoot = process.env.WPT_ROOT;
const checkoutRoot = externalRoot
	? path.resolve(externalRoot)
	: path.join(metadataRoot, "fixtures/wpt");

const requestedPaths: Array<string> = [];
const requestedModes: Array<string> = [];
const requestedBackends: Array<string> = [];
let requestedPolicy: string | undefined;
let canonical = false;
let keepArtifacts = false;
const usage =
	"usage: npm run test:wpt -- [--canonical] [--keep-artifacts] [--test <curated-path>]... [--mode normal|gc-stress]... [--backend compiled|interpreted|wire]... [--policy bail|complete]";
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

const executionKeys = new Set<string>();
for (const entry of tests) {
	const pinned = pinnedTests.get(entry.path);
	if (pinned === undefined)
		throw new Error(`missing loaded WPT source for ${entry.path}`);
	for (const variant of pinned.metadata.variants) {
		for (const dimension of dimensions.get(entry.path) ?? []) {
			executionKeys.add(
				[entry.path, variant, dimension.backend, dimension.mode].join("\0"),
			);
		}
	}
}
const plannedExecutions = executionKeys.size;
const progress = new CommandProgress("wpt");
progress.start(
	`${tests.length} files · ${plannedExecutions} executions · ${policy} policy`,
);
progress.stage(1, 2, "prepare pinned fixtures and expectations");
progress.stagePassed(1, 2, "prepare pinned fixtures and expectations");

// Building and running the selection needs the application compiler. Rejecting
// before the build root or a run directory is written keeps the gate visibly incomplete.
progress.stage(2, 2, "build and execute WPT selection");
progress.stageFailed(2, 2, "build and execute WPT selection");
progress.failed();
throw new CompilerUnavailableError("the WPT runner");
