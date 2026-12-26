import { parentPort, workerData } from "node:worker_threads";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";
import type { BuildOptions } from "../../src/test-harness.ts";

if (parentPort === null) throw new Error("WPT builds require a worker thread");
const binary = buildNativeBinary(workerData as BuildOptions);
parentPort.postMessage(resolveHarnessExecutionInvocation(binary));
