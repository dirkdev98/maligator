import * as path from "node:path";
import { maligatorCacheDirectory } from "../cache-root.ts";

const revision = "225d9c898829cd4e88a38c3605c05eba2d3730b6";

export const TEST262_METADATA = {
	path: path.join(maligatorCacheDirectory(), "test262-corpora", revision),
	repository: "tc39/test262",
	revision,
	reportPath: ".cache/mal-build/test262",
	outputFile: "scripts/test262.json",

	// A hung compiler would otherwise hold a worker until the job limit; the slowest
	// case build is a few seconds.
	compileTimeoutMs: 180_000,
	// Eval-heavy conformance cases exceed 40 seconds on supported Linux hosts.
	runTimeoutMs: 120_000,
	gcStressRunTimeoutMs: 1_200_000,
	/** Persist every per-test runtime above this threshold in local reports. */
	runtimeOutlierThresholdMs: 5_000,
};
