import { createWorkerUrl, Worker } from "maligator:workers";
import { describeError, refusedHelper } from "./helper-host.ts";
import type {
	HelperEvents,
	HelperHost,
	HelperInbound,
	HelperOutbound,
	HelperThread,
} from "./helper-host.ts";

const entry = createWorkerUrl("./worker.ts", import.meta.url);

/**
 * Queue bounds of every helper endpoint. The defaults (16 MiB per message) are sized
 * for application messages; a compile request carries a whole module's source with
 * its facts, and a bundled library alone can approach that. Six requests at most are
 * posted to a helper at once (`HELPER_MAX_DEPTH` in the scheduler), and releases are
 * small but one per module, so the count bound covers a large graph's releases
 * queued behind a long job. The runtime's process-wide bounds (65536 messages,
 * 512 MiB) still apply across all endpoints.
 */
const QUEUE_LIMITS = {
	maxQueuedMessages: 16_384,
	maxQueuedBytes: 256 * 2 ** 20,
	maxMessageBytes: 128 * 2 ** 20,
} as const;

/**
 * Helper threads on `maligator:workers`. `worker.ready` marks module startup; the
 * compiler's own ready message follows initialization over the port. `closed`
 * resolves after the thread is joined, whether it exited, failed or was terminated.
 */
export const helperHost: HelperHost = {
	name: "native",
	heapLimit: true,
	startupUs: 5_000,
	warmupUs: 0,
	// Estimate for two posts in each direction and the codecs. Check family
	// batch CPU and codec time on this host before changing the cutoff.
	familyBatchUs: 4_000,
	automaticHelpers: 7,
	start(heapLimitMb: number, events: HelperEvents): HelperThread {
		let worker: Worker<HelperInbound, HelperOutbound>;
		try {
			worker = new Worker<HelperInbound, HelperOutbound>(entry, {
				...QUEUE_LIMITS,
				maxHeapBytes: heapLimitMb * 2 ** 20,
			});
		} catch (error) {
			return refusedHelper(error, events);
		}
		let started = false;
		worker.ready.then(
			() => {
				started = true;
			},
			// `closed` reports the same failure with its exit record.
			() => undefined,
		);
		worker.port.onmessage = (event) => events.message(event.data);
		worker.port.onmessageerror = (event) => {
			events.failed(describeError(event.data));
			void worker.terminate();
		};
		void worker.closed.then((exit) => {
			if (exit.reason === "error")
				events.failed(
					started
						? describeError(exit.error)
						: `failed to start: ${describeError(exit.error)}`,
				);
			events.exited(exit.code);
		});
		return {
			id: worker.id,
			post: (message, transfer) => {
				if (worker.port.postMessage(message, transfer) === undefined)
					throw new Error("the worker port did not admit the message");
			},
			terminate: async () => {
				await worker.terminate();
			},
		};
	},
	memory: (heapLimitMb) => ({
		host: "native",
		enforced: { ...QUEUE_LIMITS, maxHeapBytes: heapLimitMb * 2 ** 20 },
		unenforced: [
			"shared backing stores, native allocations outside the isolate heap, and thread stacks",
		],
	}),
};
