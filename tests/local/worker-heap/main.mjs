import assert from "node:assert/strict";
import { Worker, createWorkerUrl } from "maligator:workers";

const entry = createWorkerUrl("./worker.mjs", import.meta.url);
const mode = process.env.WORKER_HEAP_TEST;
const options = { maxHeapBytes: 8 * 2 ** 20 };

if (mode === "reclaimable") {
	const worker = new Worker(entry, options);
	const reply = new Promise((resolve) => {
		worker.port.onmessage = ({ data }) => resolve(data);
	});
	await worker.ready;
	worker.port.postMessage("reclaimable");
	assert.equal(await reply, 64);
	assert.equal((await worker.closed).code, 0);
} else {
	const exhausted = new Worker(entry, options);
	const sibling = new Worker(entry, options);
	let errorEvent;
	exhausted.addEventListener("error", ({ error }) => {
		errorEvent = error;
	});
	await Promise.all([exhausted.ready, sibling.ready]);
	exhausted.port.postMessage(mode);
	const exit = await exhausted.closed;
	assert.equal(exit.reason, "error");
	assert.equal(exit.code, 1);
	assert.ok(exit.error instanceof Error);
	assert.equal(exit.error.code, "ERR_WORKER_OUT_OF_MEMORY");
	assert.equal(errorEvent, exit.error);

	const reply = new Promise((resolve) => {
		sibling.port.onmessage = ({ data }) => resolve(data);
	});
	sibling.port.postMessage(41);
	assert.equal(await reply, 42);
	assert.equal((await sibling.closed).code, 0);
}
console.log("done");
