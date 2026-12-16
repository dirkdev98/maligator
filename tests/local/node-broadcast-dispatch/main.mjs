import { BroadcastChannel, Worker } from "node:worker_threads";

async function postDuringClose() {
	const name = "events\0📨";
	const sender = new BroadcastChannel(name);
	const receiver = new BroadcastChannel(name);
	const result = new Promise((resolve) => {
		receiver.onmessage = ({ data }) => resolve(data.value);
	});
	sender.postMessage({
		get value() {
			sender.close();
			return "posted during close";
		},
	});
	console.log(await result);
	receiver.close();
}

async function workerCreationOrder() {
	const gate = new Int32Array(new SharedArrayBuffer(4));
	const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
		workerData: gate.buffer,
	});
	worker.on("message", (data) => {
		if (data === "ready") {
			const sender = new BroadcastChannel("\uD800");
			sender.postMessage("one");
			sender.postMessage("two");
			sender.close();
			Atomics.store(gate, 0, 1);
			Atomics.notify(gate, 0);
		} else {
			console.log(data);
		}
	});
}

if (process.argv[2] === "worker-order") await workerCreationOrder();
else await postDuringClose();
