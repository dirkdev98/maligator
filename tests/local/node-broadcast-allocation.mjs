import assert from "node:assert/strict";
import { BroadcastChannel } from "node:worker_threads";

const name = "allocation";
const sender = new BroadcastChannel(name);
const peers = [];
const deliveries = [];

function addPeer() {
	const peer = new BroadcastChannel(name);
	const received = [];
	peers.push(peer);
	deliveries.push(received);
	return new Promise((resolve) => {
		peer.onmessage = ({ data }) => {
			received.push(data);
			if (data === "second") resolve();
		};
	});
}

try {
	const done = [addPeer()];
	globalThis.failTargetAllocation(false);
	assert.throws(() => sender.postMessage("failed initial allocation"), /Out of memory/);
	const capacity = globalThis.recipientAllocationProbe();
	assert.ok(capacity >= 1);
	while (peers.length <= capacity) done.push(addPeer());

	globalThis.failTargetAllocation(true);
	assert.throws(() => sender.postMessage("failed growth"), /Out of memory/);
	assert.ok(globalThis.recipientAllocationProbe() > 0);

	sender.postMessage("first");
	sender.postMessage("second");
	await Promise.all(done);
	for (const received of deliveries) assert.deepEqual(received, ["first", "second"]);
} finally {
	sender.close();
	for (const peer of peers) peer.close();
}
console.log("Broadcast allocation failure PASS");
