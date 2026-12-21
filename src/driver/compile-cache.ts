import { constants, enableCompileCache } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let cacheRoot: string | undefined;

/** Enables Node's compile cache for this process and remembers its root for helper workers. */
export function enableDriverCompileCache(): void {
	const configured = process.env.NODE_COMPILE_CACHE;
	const root = resolve(configured || join(tmpdir(), "node-compile-cache"));
	const { status } = enableCompileCache(root);
	if (
		status === constants.compileCacheStatus.ENABLED ||
		(status === constants.compileCacheStatus.ALREADY_ENABLED && configured)
	) {
		cacheRoot = root;
	}
}

/** The environment a helper worker needs to share the coordinator's compile cache. */
export function workerCompileCacheEnvironment(): NodeJS.ProcessEnv | undefined {
	// A worker is a fresh isolate that parses and compiles the whole compiler again, and
	// Node enables its cache only from the environment at worker startup. Pass the root
	// given to `enableCompileCache`, not `getCompileCacheDir()`: Node appends its version
	// directory to whatever it gets, so the reported directory nests a second level and
	// the helpers never read the coordinator's entries.
	return cacheRoot === undefined
		? undefined
		: { ...process.env, NODE_COMPILE_CACHE: cacheRoot };
}
