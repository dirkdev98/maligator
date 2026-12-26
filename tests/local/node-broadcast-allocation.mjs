import { BroadcastChannel } from "node:worker_threads";

const name = "allocation";
const sender = new BroadcastChannel(name);
const received = [];
const peerCount = 5;
for (let index = 0; index < peerCount; index++) {
	const peer = new BroadcastChannel(name);
	peer.onmessage = ({ data }) => {
		received.push([index, data]);
		if (data === "ready") {
			peer.close();
			if (index === peerCount - 1) console.log(JSON.stringify(received));
		}
	};
}

for (const capacity of [4, 8]) {
	globalThis.failTargetAllocation(capacity);
	try {
		sender.postMessage("failed");
		console.log("post succeeded");
	} catch (error) {
		console.log(error.message);
	}
}
sender.postMessage("ready");
sender.close();
