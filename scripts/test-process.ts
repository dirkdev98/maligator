import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { maligatorCacheBaseDirectory } from "../src/cache-root.ts";
import { processIsAlive } from "../src/process-state.ts";
import { privateTestCacheEnvironment } from "./test-environment.ts";

function stopTestProcesses(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) return;
	if (process.platform === "win32") {
		if (child.exitCode === null && child.signalCode === null) {
			spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
				stdio: "ignore",
			});
		}
		return;
	}
	try {
		process.kill(-child.pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

async function sweepTestScratch(root: string): Promise<void> {
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	// A name without a PID has no owner to check. No test run lasts a day, so by then
	// its wrapper is gone.
	const unownedCutoff = Date.now() - 24 * 60 * 60 * 1000;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const owner = /^([1-9]\d*)-maligator-tests-[a-zA-Z0-9]{6}$/.exec(entry.name);
		const directory = path.join(root, entry.name);
		try {
			if (owner !== null) {
				if (processIsAlive(Number(owner[1]))) continue;
			} else {
				if (!/^maligator-tests-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
				if ((await lstat(directory)).mtimeMs >= unownedCutoff) continue;
			}
			await rm(directory, { recursive: true, force: true });
		} catch {
			// Another wrapper can remove it first, or permissions can prevent cleanup.
		}
	}
}

// Fixtures live outside the project so module resolution cannot find its dependencies.
function createTestTemporaryDirectory(keepArtifacts: boolean): string {
	const prefix = "maligator-tests-";
	if (process.env.CI === "true") {
		// Tests compare compiler paths with paths they create, and macOS's temp root is
		// behind a symlink.
		return mkdtempSync(path.join(realpathSync(os.tmpdir()), prefix));
	}
	const root = path.join(maligatorCacheBaseDirectory(), "test-tmp");
	mkdirSync(root, { recursive: true });
	// Put the keep marker in the name so it exists as soon as the directory does.
	const marker = keepArtifacts ? "kept-" : "";
	const temporary = mkdtempSync(path.join(root, `${process.pid}-${prefix}${marker}`));
	// Recursive deletion can run alongside tests without delaying their start.
	void sweepTestScratch(root);
	return temporary;
}

/**
 * Node's compile cache for the builds of a test run, with the whole compiler in it. Without
 * one, each helper thread of a build strips the compiler's types in WebAssembly, and on
 * Apple silicon such a thread now and then stops with SIGILL at a valid instruction that V8
 * had just written. So a process with a single thread fills the cache before the run.
 */
export function compileCacheEnvironment(environment: NodeJS.ProcessEnv): {
	readonly NODE_COMPILE_CACHE: string;
} {
	const repository = path.resolve(import.meta.dirname, "..");
	const cache = {
		// Every run has a temporary directory of its own, where Node would start a new one.
		NODE_COMPILE_CACHE:
			environment.NODE_COMPILE_CACHE ?? path.join(repository, ".cache/node-compile"),
	};
	// The entry of the helpers ends for want of a parent port, once all that it imports ran.
	spawnSync(process.execPath, [path.join(repository, "src/driver/worker.ts")], {
		env: { ...environment, ...cache },
		stdio: "ignore",
	});
	return cache;
}

/**
 * Owns test scratch until the child exits; retained artifacts are always explicit.
 * `sharedBuildJobs` opens a pool of build slots the child's test processes share.
 */
export async function runTestProcess(
	executable: string,
	args: ReadonlyArray<string>,
	options: {
		environment: NodeJS.ProcessEnv;
		keepArtifacts?: boolean;
		sharedBuildJobs?: number;
	},
): Promise<number> {
	const temporary = createTestTemporaryDirectory(options.keepArtifacts === true);
	const sharedBuildJobs = options.sharedBuildJobs ?? 0;
	const slots =
		sharedBuildJobs > 0 ? mkdtempSync(path.join(temporary, "build-slots-")) : undefined;
	let child: ChildProcess | undefined;
	let interrupted: NodeJS.Signals | undefined;
	let forceStop: NodeJS.Timeout | undefined;
	const stop = (signal: NodeJS.Signals) => {
		if (child === undefined) return;
		if (interrupted !== undefined) {
			stopTestProcesses(child, "SIGKILL");
			return;
		}
		interrupted = signal;
		stopTestProcesses(child, signal);
		forceStop = setTimeout(() => {
			if (child !== undefined) stopTestProcesses(child, "SIGKILL");
		}, 5000);
		forceStop.unref();
	};
	const onInterrupt = () => stop("SIGINT");
	const onTerminate = () => stop("SIGTERM");
	try {
		const launched = spawn(executable, [...args], {
			stdio: "inherit",
			detached: process.platform !== "win32",
			env: {
				...options.environment,
				...privateTestCacheEnvironment(temporary, options.environment),
				MAL_TEST_KEEP_ARTIFACTS: options.keepArtifacts === true ? "1" : undefined,
				// A nested run replaces any pool it inherited with its own, or with none.
				MAL_SHARED_BUILD_JOBS: slots === undefined ? undefined : String(sharedBuildJobs),
				MAL_SHARED_BUILD_SLOTS: slots,
				TMPDIR: temporary,
				TMP: temporary,
				TEMP: temporary,
			},
		});
		child = launched;
		process.on("SIGINT", onInterrupt);
		process.on("SIGTERM", onTerminate);
		const result = await new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
		}>((resolve, reject) => {
			launched.once("error", reject);
			launched.once("close", (code, signal) => resolve({ code, signal }));
		});
		const signal = interrupted ?? result.signal;
		return signal === null ? (result.code ?? 1) : 128 + os.constants.signals[signal];
	} finally {
		process.removeListener("SIGINT", onInterrupt);
		process.removeListener("SIGTERM", onTerminate);
		if (forceStop !== undefined) clearTimeout(forceStop);
		// A completed test runner can leave subprocesses in its private process group.
		if (child !== undefined) stopTestProcesses(child, "SIGKILL");
		if (options.keepArtifacts === true) {
			console.log(`[test-artifacts] retained ${temporary}`);
		} else {
			// A store trims itself in a detached process, which can still write its usage here.
			rmSync(temporary, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	}
}
