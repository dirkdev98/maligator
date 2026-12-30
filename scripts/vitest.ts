import { readFileSync } from "node:fs";
import * as path from "node:path";
import { CommandProgress } from "../src/command-progress.ts";
import {
	nestedTestWorkerAllocation,
	testProcessBuildJobs,
	workerBudget,
	workerCount,
	workerEnvironment,
} from "../src/worker-budget.ts";
import {
	nativeTestPackEnvironment,
	plannedNativeTestWorkload,
} from "./native-test-pack.ts";
import {
	assertLoopbackAvailable,
	testSelectionRequiresLoopback,
} from "./test-environment.ts";
import { compileCacheEnvironment, runTestProcess } from "./test-process.ts";
import { constrainVitestMaxWorkers } from "./vitest-arguments.ts";

const FULL_ONLY_ARGUMENT = "--maligator-unit-full-only";
const keepArtifacts = process.argv.includes("--keep-artifacts");
const userArguments = process.argv
	.slice(2)
	.filter(
		(argument) => argument !== FULL_ONLY_ARGUMENT && argument !== "--keep-artifacts",
	);
const runFullOnlyUnitTests = process.argv.includes(FULL_ONLY_ARGUMENT);
const loopbackTests = new Set(
	readFileSync("tests/test-suite-native-loopback.txt", "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#")),
);
if (testSelectionRequiresLoopback(userArguments, loopbackTests)) {
	try {
		await assertLoopbackAvailable();
	} catch (error) {
		console.error(`[vitest] ${error instanceof Error ? error.message : String(error)}`);
		process.exit(2);
	}
}
const budget = workerBudget(process.env.MALIGATOR_WORKERS);
const nativeProject = userArguments.some(
	(argument, index) =>
		argument === "--project=native" ||
		(argument === "--project" && userArguments[index + 1] === "native"),
);
const selectedTestFiles = userArguments.filter((argument) =>
	argument.endsWith(".test.ts"),
);
const workload = nativeProject ? plannedNativeTestWorkload(process.env) : "non-native";
const plannedAllocation = nestedTestWorkerAllocation(
	budget,
	selectedTestFiles.length,
	workload,
);
const testWorkers = workerCount(
	process.env.MAL_TEST_WORKERS,
	"MAL_TEST_WORKERS",
	plannedAllocation.testWorkers,
	plannedAllocation.testWorkers,
);
const allocatedArguments = nativeProject
	? constrainVitestMaxWorkers(userArguments, testWorkers)
	: userArguments;
const arguments_ = allocatedArguments.some(
	(argument) => argument === "--configLoader" || argument.startsWith("--configLoader="),
)
	? allocatedArguments
	: ["--configLoader", "runner", ...allocatedArguments];
const progress = new CommandProgress("vitest");
progress.start(arguments_.length === 0 ? "watch all projects" : arguments_.join(" "));
progress.stage(1, 1, "run tests");

const environment: NodeJS.ProcessEnv = {
	...workerEnvironment(budget),
	...process.env,
	MALIGATOR_WORKERS: String(budget),
	MAL_TEST_WORKERS: String(testWorkers),
	MAL_PREPARATION_BUILD_JOBS: process.env.MAL_PREPARATION_BUILD_JOBS ?? String(budget),
};
Object.assign(environment, compileCacheEnvironment(environment));
if (runFullOnlyUnitTests) environment.MAL_TEST_UNIT_FULL_ONLY = "1";
else delete environment.MAL_TEST_UNIT_FULL_ONLY;
if (nativeProject)
	Object.assign(environment, await nativeTestPackEnvironment(environment, userArguments));
const status = await runTestProcess(
	process.execPath,
	[path.resolve("node_modules/vitest/vitest.mjs"), ...arguments_],
	{
		environment,
		keepArtifacts,
		sharedBuildJobs: nativeProject
			? testProcessBuildJobs(budget, testWorkers).sharedBuildJobs
			: 0,
	},
);
if (status === 0) {
	progress.stagePassed(1, 1, "run tests");
	progress.complete();
} else {
	progress.stageFailed(1, 1, "run tests");
	progress.failed();
	process.exitCode = status;
}
