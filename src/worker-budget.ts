import * as os from "node:os";

export function workerCount(
	configured: string | undefined,
	name: string,
	fallback: number,
	limit = os.availableParallelism(),
): number {
	const count = configured === undefined ? fallback : Number(configured);
	if (
		(configured !== undefined && !/^\d+$/.test(configured)) ||
		!Number.isSafeInteger(count) ||
		count < 1
	)
		throw new Error(`${name} must be a positive integer`);
	return Math.min(count, Math.max(1, limit));
}

export function workerBudget(
	configured: string | undefined,
	available = os.availableParallelism(),
): number {
	return workerCount(
		configured,
		"MALIGATOR_WORKERS",
		Math.max(1, Math.floor(available / 2)),
		available,
	);
}

type TestWorkload = "non-native" | "prepared-native" | "cold-native";

export function nativeTestWorkload(
	environment: NodeJS.ProcessEnv,
	sanitized: boolean,
	preparesPacks = false,
): TestWorkload {
	// CI can prepare a base sanitizer pack and still need to compile a cold
	// fixture variant inside the compiler subprocess deadline.
	if (
		sanitized &&
		environment.GITHUB_ACTIONS === "true" &&
		!environment.MALIGATOR_NATIVE_CACHE_RESTORED &&
		!environment.MALIGATOR_NATIVE_SHARED_RESTORED
	) {
		return "cold-native";
	}
	return preparesPacks ||
		environment.MALIGATOR_RUNTIME_PACK ||
		(!sanitized &&
			environment.MAL_NATIVE_PREWARM !== "0" &&
			environment.MALIGATOR_DRIVER_PACK)
		? "prepared-native"
		: "cold-native";
}

/** Allocates test processes and the build jobs available while they run. */
export function nestedTestWorkerAllocation(
	workers: number,
	selectedTestFiles: number,
	workload: TestWorkload,
	requestedTestWorkers?: number,
): { testWorkers: number; childBuildJobs: number; sharedBuildJobs: number } {
	// Prepared fixtures compile in their own process without compiler helpers.
	// A cold runtime build can use several jobs while peers wait on its artifact lock.
	const defaultTestWorkers =
		workload === "cold-native" ? Math.ceil(workers / 2) : workers;
	const concurrencyLimit = Math.min(workers, requestedTestWorkers ?? defaultTestWorkers);
	const testWorkers = Math.max(
		1,
		selectedTestFiles > 0
			? Math.min(concurrencyLimit, selectedTestFiles)
			: concurrencyLimit,
	);
	const { childBuildJobs, sharedBuildJobs } = testProcessBuildJobs(workers, testWorkers);
	return {
		testWorkers,
		childBuildJobs,
		sharedBuildJobs: workload === "non-native" ? 0 : sharedBuildJobs,
	};
}

/** Each test process's own build jobs, and the jobs left over for a shared pool. */
export function testProcessBuildJobs(
	workers: number,
	testWorkers: number,
): { childBuildJobs: number; sharedBuildJobs: number } {
	const childBuildJobs = Math.max(1, Math.floor(workers / testWorkers));
	return {
		childBuildJobs,
		sharedBuildJobs: Math.max(0, workers - testWorkers * childBuildJobs),
	};
}

export function buildWorkerCount(
	environment: NodeJS.ProcessEnv,
	variable: "MAL_BUILD_JOBS" | "CARGO_BUILD_JOBS",
	fallback: number,
): number {
	const limit =
		environment.MALIGATOR_WORKERS === undefined
			? os.availableParallelism()
			: workerBudget(environment.MALIGATOR_WORKERS);
	return workerCount(
		environment[variable],
		variable,
		environment.MALIGATOR_WORKERS === undefined ? fallback : limit,
		limit,
	);
}

export function workerEnvironment(workers: number): NodeJS.ProcessEnv {
	const count = String(workers);
	return {
		MALIGATOR_WORKERS: count,
		MAL_BUILD_JOBS: count,
		CARGO_BUILD_JOBS: count,
		MAL_SANITIZER_WORKERS: count,
		T262_COMPILE_WORKERS: count,
		UV_THREADPOOL_SIZE: count,
		RUST_TEST_THREADS: count,
		RAYON_NUM_THREADS: count,
		GOMAXPROCS: count,
	};
}
