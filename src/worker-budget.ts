import * as os from "node:os";

/**
 * Heap limits for Node workers that run the compiler. Optimizer analyses and edits
 * outlive several of V8's default young collections, which then copy and promote
 * them repeatedly; a larger young generation lets most of them die before a scavenge.
 */
export const COMPILER_WORKER_RESOURCE_LIMITS = Object.freeze({
	maxYoungGenerationSizeMb: 384,
});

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

/**
 * Splits a worker budget between concurrent test processes. Build-heavy native
 * selections run half as many processes as workers, rounded up: each process gets an
 * even share of build jobs, and the jobs the split leaves over form a pool the
 * processes share (`sharedBuildJobs`), so an odd budget still lets the process that
 * builds a runtime use two jobs without running more compilers than workers. Other
 * selections hardly build, so they keep one process per worker and no pool.
 */
export function nestedTestWorkerAllocation(
	workers: number,
	selectedTestFiles: number,
	buildHeavy: boolean,
	requestedTestWorkers?: number,
): { testWorkers: number; childBuildJobs: number; sharedBuildJobs: number } {
	const concurrencyLimit = Math.min(
		workers,
		requestedTestWorkers ?? (buildHeavy ? Math.max(1, Math.ceil(workers / 2)) : workers),
	);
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
		sharedBuildJobs: buildHeavy ? sharedBuildJobs : 0,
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
