import { parentPort, workerData } from "maligator:workers";
import { observe, signal, wait } from "./observe.mjs";

const { gate, count } = workerData;
const trace = observe(parentPort, count);
parentPort.start();

setImmediate(() => {
	signal(gate, 0);
	wait(gate, 1);
	for (let value = 0; value < count; value++) parentPort.postMessage(value);
	signal(gate, 2);
});

parentPort.postMessage(await trace);
