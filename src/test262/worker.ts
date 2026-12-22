import { on } from "node:events";
import { rmSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { BuildSession } from "../driver/build.ts";
import type { Test262Measurements } from "./inventory.ts";
import type { Test262CaseOutcome } from "./queue.ts";
import { observeTest262Case } from "./run.ts";
import type { Test262RunOptions, Test262Work, Test262WorkerMessage } from "./run.ts";

// Only `startTest262Worker` loads this module, as a thread entry. It stays out of
// run.ts because test pools also run modules on worker threads, where a top-level
// message loop would capture the pool's own port.
if (parentPort === null)
	throw new Error("test262 case worker must run on a worker thread");
const port = parentPort;
const options = workerData as Test262RunOptions;
const session = new BuildSession();
try {
	for await (const [work] of on(port, "message") as AsyncIterableIterator<
		[Test262Work | null]
	>) {
		if (work === null) break;
		let outcome: Test262CaseOutcome<Test262Measurements>;
		try {
			outcome = await observeTest262Case(options, work, session, () =>
				port.postMessage({ compiled: true } satisfies Test262WorkerMessage),
			);
		} catch (error) {
			outcome = {
				kind: "observed",
				observation: {
					verdict: "HARNESS_ERROR",
					layer: "harness",
					reason: `runner failure: ${error instanceof Error ? error.message : String(error)}`,
					diagnostic:
						error instanceof Error ? (error.stack ?? error.message) : String(error),
				},
				recycle: true,
			};
		} finally {
			rmSync(work.directory, { recursive: true, force: true });
		}
		port.postMessage({ outcome } satisfies Test262WorkerMessage);
	}
} finally {
	await session.close();
	port.close();
}
