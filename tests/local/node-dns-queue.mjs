import assert from "node:assert/strict";
import dgram from "node:dgram";
import dns from "node:dns";
import { once } from "node:events";
import { dnsReply, readQuestion } from "./node-dns-loopback.mjs";

const server = dgram.createSocket("udp4");
let holding = true;
const { promise: held, resolve: onHeld } = Promise.withResolvers();
server.on("message", (query, remote) => {
	const question = readQuestion(query);
	const answer = () =>
		server.send(dnsReply(query, question, [[192, 0, 2, 1]]), remote.port, remote.address);
	if (question.name === "held.test" && holding) {
		onHeld();
	} else {
		answer();
	}
});
server.bind(0, "127.0.0.1");
await once(server, "listening");
const holder = new dns.promises.Resolver();
const queued = new dns.promises.Resolver();
for (const resolver of [holder, queued]) {
	resolver.setServers([`127.0.0.1:${server.address().port}`]);
}
try {
	const unrelated = holder.resolve4("held.test");
	await held;
	const requests = [];
	let refusal;
	for (let i = 0; i < 1024 && refusal === undefined; i++) {
		const request = queued.resolve4("queued.test").catch((error) => error.code);
		let outcome;
		request.then((value) => {
			outcome = value;
		});
		await Promise.resolve();
		await Promise.resolve();
		if (outcome === undefined) requests.push(request);
		else refusal = outcome;
	}
	assert.equal(refusal, "EAGAIN");
	assert.ok(requests.length > 0);
	queued.cancel();
	assert.deepEqual(
		await Promise.all(requests),
		requests.map(() => "ECANCELLED"),
	);
	const resumed = queued.resolve4("again.test");
	let schedulingError;
	resumed.catch((error) => {
		schedulingError = error;
	});
	await Promise.resolve();
	assert.equal(schedulingError, undefined);
	// The held datagram may have expired. Answer the worker's next retry.
	holding = false;
	assert.deepEqual(await unrelated, ["192.0.2.1"]);
	assert.deepEqual(await resumed, ["192.0.2.1"]);
} finally {
	holder.cancel();
	queued.cancel();
	server.close();
}
console.log("Resolver queue reuse PASS");
