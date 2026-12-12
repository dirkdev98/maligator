import { once } from "node:events";
import { BroadcastChannel, Worker } from "node:worker_threads";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { MESSAGE_WINDOW } from "../cross-thread/messages.mjs";
import { request, withWorkers } from "../cross-thread/worker-lifecycle.mjs";

const name = `mal-runtime-gap-${process.pid}`;
const channel = new BroadcastChannel(name);
try {
	const workers = [];
	for (let index = 0; index < 4; index++) {
		workers.push(
			new Worker(new URL("../cross-thread/broadcast-worker.mjs", import.meta.url), {
				workerData: name,
			}),
		);
	}
	await withWorkers(workers, async (threads) => {
		await Promise.all(threads.map((thread) => once(thread, "message")));
		await runAsyncRuntimeGapCase("worker-broadcast-fanout", async (scale) => {
			const count = 2048 * scale;
			await Promise.all(threads.map((thread) => request(thread, "reset")));
			let checksum = 0;
			for (let start = 0; start < count; start += MESSAGE_WINDOW) {
				const replies = Promise.all(threads.map((thread) => once(thread, "message")));
				const end = start + MESSAGE_WINDOW;
				for (let index = start; index < end; index++) {
					channel.postMessage({ index, topic: "results" });
				}
				for (const [{ received, sum }] of await replies) {
					if (received !== end)
						throw new Error(`Expected broadcast acknowledgement of ${end}`);
					checksum += sum;
				}
			}
			if (checksum !== (threads.length * count * (count - 1)) / 2)
				throw new Error("Broadcast checksum mismatch");
			return { operations: count * threads.length, checksum };
		});
	});
} finally {
	channel.close();
}
