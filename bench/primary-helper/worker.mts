// Worker side of the experimental one-helper primary route: runs each attempt on a
// replica and answers on the port it was given, then wakes the blocked owner.
import { parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { CorePrimaryHelper } from "../../src/compiler/core/core-primary-helper.ts";
import type {
	CorePrimaryHelperMessage,
	CorePrimaryHelperResult,
} from "../../src/compiler/core/core-primary-helper.ts";
import { lowerPrivateRestIteration } from "../../src/compiler/core/core-rest-iteration.ts";

const { port, signal } = workerData as { port: MessagePort; signal: Int32Array };
const origin = process.hrtime.bigint();
const now = () => Number(process.hrtime.bigint() - origin);
let helper: CorePrimaryHelper | undefined;
let setupNs: number | undefined;

function answer(
	result: CorePrimaryHelperResult | { kind: "error"; message: string },
): void {
	port.postMessage(result);
	Atomics.add(signal, 0, 1);
	Atomics.notify(signal, 0);
}

parentPort!.on("message", (message: CorePrimaryHelperMessage) => {
	try {
		// The owner's compile uses the same private rest-iteration pass.
		if (message.kind === "setup") {
			const startedAt = now();
			helper = new CorePrimaryHelper(message, now, lowerPrivateRestIteration);
			setupNs = now() - startedAt;
		} else {
			const result = helper!.run(message);
			answer(setupNs === undefined ? result : { ...result, setupNs });
			setupNs = undefined;
		}
	} catch (error) {
		answer({
			kind: "error",
			message: error instanceof Error ? (error.stack ?? error.message) : String(error),
		});
	}
});
