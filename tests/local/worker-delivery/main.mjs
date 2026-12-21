import { Worker, createWorkerUrl } from "maligator:workers";
import { listen, observe, signal, wait } from "./observe.mjs";

const gate = new Int32Array(new SharedArrayBuffer(12));
const count = 96;
const worker = new Worker(createWorkerUrl("./worker.mjs", import.meta.url), {
	data: { gate, count },
});
const port = worker.port;
const parent = observe(port, count);
const child = new Promise((resolve) => {
	listen(port, (value) => {
		if (typeof value === "string") resolve(value);
	});
});

port.start?.();
setImmediate(() => {
	wait(gate, 0);
	for (let value = 0; value < count; value++) port.postMessage(value);
	signal(gate, 1);
	wait(gate, 2);
});

console.log("parent:", await parent);
console.log("worker:", await child);
await worker.terminate();
