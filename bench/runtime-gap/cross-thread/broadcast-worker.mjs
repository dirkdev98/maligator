import { BroadcastChannel, parentPort, workerData } from "node:worker_threads";
import { MESSAGE_WINDOW } from "./messages.mjs";

const channel = new BroadcastChannel(workerData);
let received = 0;
let sum = 0;
channel.onmessage = ({ data }) => {
	if (data.index !== received || data.topic !== "results") {
		throw new Error(`Broadcast payload mismatch at ${received}`);
	}
	sum += data.index;
	if (++received % MESSAGE_WINDOW === 0) {
		parentPort.postMessage({ received, sum });
		sum = 0;
	}
};
parentPort.on("message", () => {
	received = 0;
	sum = 0;
	parentPort.postMessage("reset");
});
parentPort.postMessage("ready");
