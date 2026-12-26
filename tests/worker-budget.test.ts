import { describe, expect, it } from "vitest";
import { cleanTestEnvironment } from "../scripts/test-environment.ts";
import { nativeBuildEnvironmentFingerprint } from "../src/native-build-context.ts";
import { nativeBuildJobs } from "../src/native-command.ts";
import {
	buildWorkerCount,
	nativeTestWorkload,
	nestedTestWorkerAllocation,
	workerBudget,
	workerCount,
	workerEnvironment,
} from "../src/worker-budget.ts";

describe("worker allocation", () => {
	it("uses available CPU capacity for defaults and clamps explicit budgets", () => {
		expect(workerBudget(undefined, 1)).toBe(1);
		expect(workerBudget(undefined, 8)).toBe(4);
		expect(workerBudget("4", 2)).toBe(2);
		expect(workerBudget("1", 8)).toBe(1);
	});

	it.each(["0", "-1", "1.5", "1e2", "Infinity", "", "many"])(
		"rejects the invalid worker count %s",
		(value) => {
			expect(() => workerCount(value, "workers", 4, 8)).toThrow(/positive integer/);
		},
	);

	it("bounds native and Cargo pools by the allocation inherited by a test worker", () => {
		const environment = {
			...workerEnvironment(1),
			MAL_BUILD_JOBS: "8",
			CARGO_BUILD_JOBS: "8",
		};
		expect(nativeBuildJobs(environment)).toBe(1);
		expect(buildWorkerCount(environment, "CARGO_BUILD_JOBS", 8)).toBe(1);
	});

	it("splits build-heavy test pools without idling the worker budget", () => {
		expect(nestedTestWorkerAllocation(4, 17, "cold-native")).toEqual({
			testWorkers: 2,
			childBuildJobs: 2,
			sharedBuildJobs: 0,
		});
		expect(nestedTestWorkerAllocation(4, 1, "prepared-native")).toEqual({
			testWorkers: 1,
			childBuildJobs: 4,
			sharedBuildJobs: 0,
		});
		expect(nestedTestWorkerAllocation(4, 17, "non-native")).toEqual({
			testWorkers: 4,
			childBuildJobs: 1,
			sharedBuildJobs: 0,
		});
	});

	it("shares the build job an odd budget leaves over between test processes", () => {
		expect(nestedTestWorkerAllocation(3, 17, "cold-native")).toEqual({
			testWorkers: 2,
			childBuildJobs: 1,
			sharedBuildJobs: 1,
		});
	});

	it.each([3, 4])("uses the %i-worker budget for prepared native files", (budget) => {
		expect(nestedTestWorkerAllocation(budget, budget + 1, "prepared-native")).toEqual({
			testWorkers: budget,
			childBuildJobs: 1,
			sharedBuildJobs: 0,
		});
	});

	it("uses a driver pack when normal native setup can load it", () => {
		const environment = { MALIGATOR_DRIVER_PACK: "driver/pack.json" };
		expect(nativeTestWorkload(environment, false)).toBe("prepared-native");
		expect(nativeTestWorkload(environment, true)).toBe("cold-native");
		expect(nativeTestWorkload({ ...environment, MAL_NATIVE_PREWARM: "0" }, false)).toBe(
			"cold-native",
		);
	});

	it("treats a sanitizer job with only its base pack as cold on CI", () => {
		const environment = {
			GITHUB_ACTIONS: "true",
			MALIGATOR_RUNTIME_PACK: "sanitizer/pack.json",
		};
		expect(nativeTestWorkload(environment, true)).toBe("cold-native");
		for (const snapshot of [
			"MALIGATOR_NATIVE_CACHE_RESTORED",
			"MALIGATOR_NATIVE_SHARED_RESTORED",
		]) {
			expect(nativeTestWorkload({ ...environment, [snapshot]: "present" }, true)).toBe(
				"prepared-native",
			);
		}
	});

	it("preserves resource allocations when canonical runners remove runtime overrides", () => {
		expect(
			cleanTestEnvironment(
				{},
				{ ...workerEnvironment(2), MAL_GC_STRESS: "1", MAL_ASAN: "1" },
			),
		).toEqual(workerEnvironment(2));
	});

	it("keeps live-service opt-ins when canonical runners remove runtime overrides", () => {
		expect(
			cleanTestEnvironment({}, { MAL_POSTGRES_LIVE: "1", MAL_GC_STRESS: "1" }),
		).toEqual({ MAL_POSTGRES_LIVE: "1" });
	});

	it("keeps worker allocation out of native artifact identity", () => {
		expect(nativeBuildEnvironmentFingerprint(workerEnvironment(1))).toBe(
			nativeBuildEnvironmentFingerprint(workerEnvironment(4)),
		);
	});
});
