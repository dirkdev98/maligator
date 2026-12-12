import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { CHUNK_BYTES, consumeStream, makeSource, streamPatterns } from "./streams.mjs";
import { request, withWorkers } from "./worker-lifecycle.mjs";

export async function benchmarkStream(id, direction, byob = false) {
	const worker = new Worker(new URL("./streams-worker.mjs", import.meta.url));
	await withWorkers([worker], async ([thread]) => {
		await once(thread, "message");
		const fromWorker = direction === "from-worker";
		if (fromWorker) await request(thread, { mode: "prepare" });
		const patterns = fromWorker ? undefined : streamPatterns();
		await runAsyncRuntimeGapCase(id, async (scale) => {
			const count = 128 * scale;
			let checksum;
			if (fromWorker) {
				const stream = await request(thread, { mode: "produce", count });
				checksum = await consumeStream(stream, count);
			} else {
				const source = makeSource(patterns, count, byob);
				const result = request(thread, { mode: "consume", count, stream: source }, [
					source,
				]);
				if (!source.locked)
					throw new Error("Transferred readable was not locked on the sender");
				checksum = await result;
			}
			if (checksum !== count * 25.5) throw new Error("Stream checksum mismatch");
			return { operations: (count * CHUNK_BYTES) / 1024, checksum };
		});
	});
}
