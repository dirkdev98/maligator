import { BroadcastChannel, parentPort, workerData } from "node:worker_threads";

const name = "\uD800";
const first = new BroadcastChannel(name);
const priming = new BroadcastChannel(name);
priming.postMessage("older");
priming.postMessage("older");
priming.close();

const noise = Array.from({ length: 96 }, (_, index) => {
	const channel = new BroadcastChannel(index === 0 ? "\uFFFD" : "other/" + index);
	channel.onmessage = () => {
		throw new Error("received a message for a different name");
	};
	return channel;
});
const closed = new BroadcastChannel(name);
const last = new BroadcastChannel(name);
const seen = [];

first.onmessage = ({ data }) => {
	seen.push("first:" + data);
	if (data === "one") closed.close();
};
closed.onmessage = () => {
	throw new Error("a destination closed before dispatch received a message");
};
last.onmessage = ({ data }) => {
	seen.push("last:" + data);
	if (data !== "two") return;
	parentPort.postMessage(seen.join(" "));
	first.close();
	last.close();
	for (const channel of noise) channel.close();
};

const gate = new Int32Array(workerData);
parentPort.postMessage("ready");
Atomics.wait(gate, 0, 0);
