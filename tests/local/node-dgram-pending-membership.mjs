import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";

const receiver = createSocket("udp4");
const sender = createSocket("udp4");
try {
	receiver.bind(0, "127.0.0.1");
	await once(receiver, "listening");
	const message = once(receiver, "message");
	const listening = once(sender, "listening");
	let listeningEvents = 0;
	sender.on("listening", () => listeningEvents++);
	const sent = new Promise((resolve, reject) => {
		sender.send("pending send", receiver.address().port, "127.0.0.1", (error) =>
			error ? reject(error) : resolve(),
		);
	});
	sender.addMembership("239.255.42.2", "127.0.0.1");
	const [[packet]] = await Promise.all([message, sent, listening]);
	assert.equal(packet.toString(), "pending send");
	assert.equal(listeningEvents, 1);
	sender.dropMembership("239.255.42.2", "127.0.0.1");
} finally {
	sender.close();
	receiver.close();
}
console.log("Pending bind membership PASS");
