import * as path from "node:path";
import { afterEach, beforeEach, expect } from "vitest";
import { enableDriverCompileCache } from "../src/driver/compile-cache.ts";
import {
	PACK_BUILD_LOG_DIR,
	PACK_BUILD_TEST,
} from "../src/runtime-pack/build-telemetry.ts";
import { workerBudget, workerCount, workerEnvironment } from "../src/worker-budget.ts";

const budget = workerBudget(process.env.MALIGATOR_WORKERS);
const testWorkers = workerCount(
	process.env.MAL_TEST_WORKERS,
	"MAL_TEST_WORKERS",
	budget,
	budget,
);
Object.assign(
	process.env,
	workerEnvironment(Math.max(1, Math.floor(budget / testWorkers))),
);

// As the CLI does; `compileCacheEnvironment` says why the helper threads of a build need it.
enableDriverCompileCache();

const testPath = expect.getState().testPath;
if (process.env[PACK_BUILD_LOG_DIR] && testPath) {
	const file = path.relative(path.resolve(import.meta.dirname, ".."), testPath);
	process.env[PACK_BUILD_TEST] = file;
	beforeEach(({ task }) => {
		process.env[PACK_BUILD_TEST] = `${file} > ${task.name}`;
	});
	afterEach(() => {
		process.env[PACK_BUILD_TEST] = file;
	});
}
