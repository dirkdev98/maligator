import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { maligatorCacheBaseDirectory } from "../src/cache-root.ts";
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

// Locally, anything a crash leaves behind collects in one prunable directory; CI runners
// are discarded after each job. Fixtures must not live inside a project, where module
// resolution would find that project's package.json and node_modules.
function testTemporaryRoot(): string {
	// Modules are named by their real path, as in Node, and macOS's temporary directory
	// sits behind the `/var` link; tests compare compiler paths with paths they create.
	if (process.env.CI === "true") return realpathSync(os.tmpdir());
	const root = path.join(maligatorCacheBaseDirectory(), "test-tmp");
	mkdirSync(root, { recursive: true });
	return root;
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
	const temporary = mkdtempSync(path.join(testTemporaryRoot(), "maligator-tests-"));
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
