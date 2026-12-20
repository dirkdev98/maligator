import type { TestProject } from "vitest/node";
import { prepareLinuxPack, preparePack } from "../../bench/poc/pack/prepare.ts";
import { RUNTIME_PACK_OVERRIDE } from "../../src/application-build.ts";
import { sanitizerMode } from "../../src/build-flags.ts";
import { CommandProgress } from "../../src/command-progress.ts";
import { isLinuxPackTarget } from "../../src/driver/pack.ts";
import { nativeRustTarget } from "../../src/toolchain.ts";

export function setup(_project?: TestProject): void {
	if (process.env.MAL_NATIVE_PREWARM === "0" || process.env[RUNTIME_PACK_OVERRIDE])
		return;

	const target = nativeRustTarget(process.platform, process.arch);
	const sanitizer = sanitizerMode();
	if (target !== "aarch64-apple-darwin" && !isLinuxPackTarget(target)) return;
	// Leave an unavailable sanitizer configuration to each fixture's build request.
	if (
		sanitizer !== "none" &&
		(target !== "aarch64-apple-darwin" || sanitizer !== "ubsan")
	)
		return;

	const prepared = sanitizer === "none" ? process.env.MALIGATOR_POC_PACK : undefined;
	if (prepared) {
		process.env[RUNTIME_PACK_OVERRIDE] = prepared;
		return;
	}

	// Pack preparation has the whole budget before Vitest starts its workers.
	const {
		MAL_SHARED_BUILD_JOBS: _sharedJobs,
		MAL_SHARED_BUILD_SLOTS: _sharedSlots,
		MAL_PREPARATION_BUILD_JOBS: jobs,
		...inherited
	} = process.env;
	const environment =
		jobs === undefined
			? inherited
			: { ...inherited, MAL_BUILD_JOBS: jobs, CARGO_BUILD_JOBS: jobs };
	const progress = new CommandProgress("native-prepare", { cacheLease: false });
	const label = `${target} runtime pack (${sanitizer})`;
	progress.stage(1, 1, label);
	try {
		const { packJson } =
			target === "aarch64-apple-darwin"
				? preparePack({ environment, sanitizer })
				: prepareLinuxPack({ environment, target });
		process.env[RUNTIME_PACK_OVERRIDE] = packJson;
		progress.stagePassed(1, 1, label);
		progress.complete();
	} catch (error) {
		progress.stageFailed(1, 1, label);
		throw error;
	}
}
