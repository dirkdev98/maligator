// Node preload (`node --import`) for the experimental one-helper primary route. It starts
// the helper thread and publishes a blocking executor for bench/self-compile.mts, which
// stays free of thread APIs so the native driver still builds.
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import type { CorePrimaryHelperExecutor } from "../../src/compiler/core/core-primary-execution.ts";
import type {
	CorePrimaryHelperMessage,
	CorePrimaryHelperResult,
} from "../../src/compiler/core/core-primary-helper.ts";

export const CORE_PRIMARY_HELPER_EXECUTOR = Symbol.for(
	"maligator.corePrimaryHelperExecutor",
);

const signal = new Int32Array(new SharedArrayBuffer(4));
const { port1, port2 } = new MessageChannel();
const worker = new Worker(new URL("./worker.mts", import.meta.url), {
	workerData: { port: port2, signal },
	transferList: [port2],
	execArgv: [],
});
worker.unref();
port1.unref();

const executor: CorePrimaryHelperExecutor = {
	post(message: CorePrimaryHelperMessage) {
		worker.postMessage(message);
	},
	receive(now: () => number) {
		let waitNs = 0;
		for (;;) {
			const seen = Atomics.load(signal, 0);
			const received = receiveMessageOnPort(port1);
			if (received !== undefined) {
				const message = received.message as
					| CorePrimaryHelperResult
					| { kind: "error"; message: string };
				if (message.kind === "error")
					throw new Error(`Core primary helper failed: ${message.message}`);
				return { result: message, waitNs };
			}
			const waitStartedAt = now();
			Atomics.wait(signal, 0, seen);
			waitNs += now() - waitStartedAt;
		}
	},
};
(globalThis as Record<symbol, unknown>)[CORE_PRIMARY_HELPER_EXECUTOR] = executor;
