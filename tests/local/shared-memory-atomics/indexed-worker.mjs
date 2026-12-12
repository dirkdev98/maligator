import { workerData } from "node:worker_threads";

function writeWords(view, count, value) {
	for (let index = 0; index < count; index++) view[index & 1] = value;
}

const { view, gate, first, second } = workerData;
Atomics.store(gate, 0, 1);
Atomics.notify(gate, 0);
do {
	writeWords(view, 1000, second);
	writeWords(view, 1000, first);
} while (Atomics.load(gate, 1) === 0);
