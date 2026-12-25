import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { runBoundedProcess } from "./performance-process.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

/** Outlives a run, since a release's first build also compiles its runtime. */
export const previousReleaseCache = path.resolve(
	import.meta.dirname,
	"../.cache/performance/previous-release-cache",
);

/**
 * What a build of another release may use before it is stopped. The compiler of an older
 * release can outgrow the machine on a large program.
 */
export const PREVIOUS_RELEASE_MEMORY_BYTES = 6 * 1024 ** 3;

/** Keeps another version away from the cache and the runtime pack of this checkout. */
export function previousReleaseEnvironment(cache = previousReleaseCache) {
	return cleanTestEnvironment({
		MALIGATOR_CACHE_DIR: cache,
		MALIGATOR_RUNTIME_PACK: undefined,
	});
}

/** Builds `entry` for production with another release's CLI, and returns the executable. */
export async function buildWithPreviousRelease(
	cli: string,
	entry: string,
	config: unknown,
	directory: string,
	timeoutMs: number,
): Promise<string> {
	mkdirSync(directory, { recursive: true });
	const configFile = path.join(directory, "maligator.build.mjs");
	writeFileSync(configFile, `export default ${JSON.stringify(config)};\n`);
	const name = path.basename(entry).replace(/\W/g, "-");
	const { stdout, stderr, exitCode } = await runBoundedProcess(
		cli,
		["build", entry, "--production", "--name", name, "--config", configFile],
		{
			cwd: directory,
			environment: previousReleaseEnvironment(),
			timeoutMs,
			memoryLimitBytes: PREVIOUS_RELEASE_MEMORY_BYTES,
		},
	);
	const binary = stdout.trim().split("\n").at(-1) ?? "";
	if (exitCode !== 0 || !existsSync(binary))
		throw new Error(
			`the previous release failed to build ${entry} (${exitCode}):\n${stdout.slice(-2000)}\n${stderr.slice(-4000)}`,
		);
	return binary;
}
