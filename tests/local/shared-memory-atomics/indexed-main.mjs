import { once } from "node:events";
import { Worker } from "node:worker_threads";

function readWords(view, count, first, second) {
	for (let index = 0; index < count; index++) {
		const value = view[index & 1];
		if (value !== first && value !== second) throw new Error(`Torn shared word ${value}`);
	}
}

const first = Number.MIN_VALUE;
const second = -Math.PI;
const view = new Float64Array(new SharedArrayBuffer(16));
const gate = new Int32Array(new SharedArrayBuffer(8));
view.fill(first);
const worker = new Worker(new URL("./indexed-worker.mjs", import.meta.url), {
	workerData: { view, gate, first, second },
});
const exited = once(worker, "exit");
try {
	if (Atomics.wait(gate, 0, 0, 5000) === "timed-out")
		throw new Error("Writer never started");
	readWords(view, 100000, first, second);
} finally {
	Atomics.store(gate, 1, 1);
}
const [exitCode] = await exited;
if (exitCode !== 0) throw new Error(`Writer exited with ${exitCode}`);
console.log("shared indexed words passed");
