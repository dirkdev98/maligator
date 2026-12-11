import { parentPort, workerData } from "node:worker_threads";

const { port, gate, count } = workerData;
let index = 0;
port.on("message", (value) => {
	if (value !== index++) throw new Error("the worker lost a message during its wait");
	if (index === count) port.close();
});
parentPort.postMessage("ready");
Atomics.wait(gate, 0, 0);
for (let index = 0; index < count; index++) port.postMessage(-1 - index);
Atomics.store(gate, 1, 1);
Atomics.notify(gate, 1);
