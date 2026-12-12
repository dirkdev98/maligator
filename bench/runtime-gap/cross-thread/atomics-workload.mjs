import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { pingPong, produceRing, ringState } from "./atomics.mjs";
import { request, withWorkers } from "./worker-lifecycle.mjs";

export async function benchmarkAtomics(id, mode) {
	const worker = new Worker(new URL("./atomics-worker.mjs", import.meta.url));
	const ring = mode === "ring";
	const blocks = ring ? 65536 : 2048;
	await withWorkers([worker], async ([thread]) => {
		await once(thread, "message");
		await runAsyncRuntimeGapCase(id, async (scale) => {
			const state = ring ? ringState() : new Int32Array(new SharedArrayBuffer(8));
			const count = blocks * scale;
			const answer = request(thread, { mode, state, count });
			if (ring) produceRing(state, count);
			else pingPong(state, count, true);
			const checksum = await answer;
			if (checksum !== (count * (count - 1)) / 2)
				throw new Error("Shared memory checksum mismatch");
			return { operations: ring ? (count * 4) / 1024 : count, checksum };
		});
	});
}
