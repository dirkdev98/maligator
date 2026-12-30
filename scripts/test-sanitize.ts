import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { sanitizerTestEnvironment } from "../src/build-flags.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { TEST_TELEMETRY_ENV } from "../src/test-telemetry.ts";
import {
	nestedTestWorkerAllocation,
	testProcessBuildJobs,
	workerBudget,
	workerCount,
	workerEnvironment,
} from "../src/worker-budget.ts";
import {
	commandEnvironmentPlan,
	requirementsForCommand,
} from "./command-requirements.ts";
import {
	nativeTestPackEnvironment,
	plannedNativeTestWorkload,
} from "./native-test-pack.ts";
import { cleanTestEnvironment } from "./test-environment.ts";
import { compileCacheEnvironment, runTestProcess } from "./test-process.ts";

export function sanitizerEnvironment(
	platform: NodeJS.Platform,
	environment: NodeJS.ProcessEnv = process.env,
	availableParallelism = os.availableParallelism(),
	selectedTestFiles = 0,
): NodeJS.ProcessEnv {
	const telemetry = environment[TEST_TELEMETRY_ENV];
	const budget = workerBudget(environment.MALIGATOR_WORKERS, availableParallelism);
	const requestedTestWorkers = environment.MAL_SANITIZER_WORKERS;
	const { testWorkers } = nestedTestWorkerAllocation(
		budget,
		selectedTestFiles,
		plannedNativeTestWorkload(sanitizerTestEnvironment(platform, environment), platform),
		requestedTestWorkers === undefined
			? undefined
			: workerCount(requestedTestWorkers, "MAL_SANITIZER_WORKERS", budget, budget),
	);
	const buildJobs = workerCount(
		environment.MAL_BUILD_JOBS,
		"MAL_BUILD_JOBS",
		budget,
		budget,
	);
	const preparationBuildJobs = workerCount(
		environment.MAL_PREPARATION_BUILD_JOBS,
		"MAL_PREPARATION_BUILD_JOBS",
		budget,
		budget,
	);
	const shared = {
		...workerEnvironment(budget),
		...(telemetry === undefined ? {} : { [TEST_TELEMETRY_ENV]: telemetry }),
		// Standalone runners otherwise leave VM reclamation to process exit.
		MAL_GC_AT_EXIT: "1",
		MAL_BUILD_JOBS: String(buildJobs),
		CARGO_BUILD_JOBS: String(
			workerCount(environment.CARGO_BUILD_JOBS, "CARGO_BUILD_JOBS", buildJobs, budget),
		),
		MAL_SANITIZER_WORKERS: String(testWorkers),
		MAL_TEST_WORKERS: String(testWorkers),
		MAL_PREPARATION_BUILD_JOBS: String(preparationBuildJobs),
		...(environment.MAL_NATIVE_PREWARM === undefined
			? {}
			: { MAL_NATIVE_PREWARM: environment.MAL_NATIVE_PREWARM }),
	};
	return sanitizerTestEnvironment(platform, {
		...shared,
		DYLD_INSERT_LIBRARIES: environment.DYLD_INSERT_LIBRARIES,
	});
}

export async function runSanitizerTests(args = process.argv.slice(2)): Promise<number> {
	const selectedTestFiles = args.filter((argument) => argument.endsWith(".test.ts"));
	const selected = sanitizerEnvironment(
		process.platform,
		process.env,
		os.availableParallelism(),
		selectedTestFiles.length,
	);
	const mode = selected.MAL_UBSAN === "1" ? "UBSan" : "ASan+UBSan";
	const keepArtifacts = args.includes("--keep-artifacts");
	const testArguments = args.filter((argument) => argument !== "--keep-artifacts");
	if (args.includes("--plan=json")) {
		console.log(
			JSON.stringify(
				{
					...commandEnvironmentPlan(requirementsForCommand("native")),
					mode,
					environment: selected,
					keepArtifacts,
					invocation: [
						process.execPath,
						"node_modules/vitest/vitest.mjs",
						"run",
						"--project",
						"native",
						...testArguments.filter((argument) => argument !== "--plan=json"),
					],
				},
				null,
				2,
			),
		);
		return 0;
	}
	const progress = new CommandProgress("sanitize");
	progress.stage(1, 1, `${mode} native tests on ${process.platform}`);
	const environment = cleanTestEnvironment(selected);
	Object.assign(
		environment,
		compileCacheEnvironment(environment),
		await nativeTestPackEnvironment(environment, [
			"run",
			"--project",
			"native",
			...testArguments,
		]),
	);
	const status = await runTestProcess(
		process.execPath,
		["node_modules/vitest/vitest.mjs", "run", "--project", "native", ...testArguments],
		{
			environment,
			keepArtifacts,
			sharedBuildJobs: testProcessBuildJobs(
				Number(selected.MALIGATOR_WORKERS),
				Number(selected.MAL_TEST_WORKERS),
			).sharedBuildJobs,
		},
	);
	if (status === 0) {
		progress.stagePassed(1, 1, `${mode} native tests on ${process.platform}`);
		progress.complete();
	} else {
		progress.stageFailed(1, 1, `${mode} native tests on ${process.platform}`);
	}
	return status;
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	process.exitCode = await runSanitizerTests();
}
