import { BroadcastChannel } from "node:worker_threads";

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
