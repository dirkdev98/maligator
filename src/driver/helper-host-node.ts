import { deserialize, serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { workerCompileCacheEnvironment } from "./compile-cache.ts";
import { refusedHelper } from "./helper-host.ts";
import type {
	HelperEvents,
	HelperHost,
	HelperOutbound,
	HelperThread,
} from "./helper-host.ts";

/** Helper threads on `node:worker_threads`, each with a V8 old-generation limit. */
export const helperHost: HelperHost = {
	name: "node",
	heapLimit: true,
	startupUs: 30_000,
	// 450 to 550 ms CPU per helper building Express, from about 2.5 to 3 G instructions.
	warmupUs: 500_000,
	// The compiler's code isn't hot yet in a helper that has only lowered a few families, and the
	// copies that come back have other shapes than its own objects, so that V8 compiles the code
	// that reads them again. Builds of one large module and of many got slower with it.
	familyBatchUs: Infinity,
	automaticHelpers: 3,
	start(heapLimitMb: number, events: HelperEvents): HelperThread {
		let worker: Worker;
		try {
			worker = new Worker(new URL("./worker.ts", import.meta.url), {
				resourceLimits: { maxOldGenerationSizeMb: heapLimitMb },
				env: workerCompileCacheEnvironment(),
			});
		} catch (error) {
			return refusedHelper(error, events);
		}
		worker.on("message", (message: HelperOutbound) => events.message(message));
		// Node reports an uncaught error, a failed module evaluation and
		// ERR_WORKER_OUT_OF_MEMORY here, always followed by 'exit'.
		worker.on("messageerror", (error: Error) => {
			events.failed(error.message);
			void worker.terminate();
		});
		worker.on("error", (error: Error) => events.failed(error.message));
		worker.on("exit", (code: number) => events.exited(code));
		return {
			id: worker.threadId,
			post: (message, transfer) => worker.postMessage(message, transfer),
			terminate: async () => {
				await worker.terminate();
			},
			leave: () => void worker.unref(),
		};
	},
	memory: (heapLimitMb) => ({
		host: "node",
		enforced: { maxOldGenerationSizeMb: heapLimitMb },
		unenforced: [
			"memory outside the JavaScript heap, such as buffers, and allocations larger than V8's 16 MB grace at the limit",
		],
	}),
	/** Node's `postMessage` clones with the V8 serializer, so its round trip is the transport's. */
	measure(message) {
		const started = performance.now();
		const bytes = serialize(message);
		deserialize(bytes);
		return { bytes: bytes.length, ms: performance.now() - started };
	},
};
