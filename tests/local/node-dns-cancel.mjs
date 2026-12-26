import assert from "node:assert/strict";
import dgram from "node:dgram";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { once } from "node:events";
import net from "node:net";
import { dnsReply, readQuestion, u16 } from "./node-dns-loopback.mjs";

function callbackQuery(resolver, method, name) {
	return new Promise((resolve) => {
		let called = false;
		resolver[method](name, (error, value) => {
			assert.equal(called, false, `${method} callback ran twice for ${name}`);
			called = true;
			resolve(error ? error.code : value);
		});
	});
}

const code = (error) => error.code;
const server = dgram.createSocket("udp4");
const heldNames = new Set(["callback.test", "promise.test", "other.test", "module.test"]);
const held = new Map();
const { promise: queriesArrived, resolve: allArrived } = Promise.withResolvers();
const txtRecord = [[2, 111, 107]];
const tcpSockets = new Set();
const { promise: tcpQueryArrived, resolve: onTcpQuery } = Promise.withResolvers();
const { promise: tcpQueryClosed, resolve: onTcpClosed } = Promise.withResolvers();
const tcpTimeouts = new Map();
const tcpServer = net.createServer((socket) => {
	tcpSockets.add(socket);
	socket.on("close", () => tcpSockets.delete(socket));
	let buffered = Buffer.alloc(0);
	socket.on("data", (chunk) => {
		buffered = Buffer.concat([buffered, chunk]);
		while (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0)) {
			const end = 2 + buffered.readUInt16BE(0);
			const query = buffered.subarray(2, end);
			buffered = buffered.subarray(end);
			const question = readQuestion(query);
			if (question.name === "tcp-cancel.test") {
				socket.once("close", onTcpClosed);
				onTcpQuery();
			} else if (question.name.startsWith("tcp-timeout-")) {
				tcpTimeouts.set(question.name, (tcpTimeouts.get(question.name) ?? 0) + 1);
			} else {
				const answer = dnsReply(query, question, txtRecord);
				socket.write(Buffer.concat([Buffer.from(u16(answer.length)), answer]));
			}
		}
	});
});
server.on("message", (query, remote) => {
	const question = readQuestion(query);
	const answer = dnsReply(query, question, question.type === 16 ? txtRecord : []);
	if (question.name.startsWith("tcp-")) {
		const truncated = dnsReply(query, question, []);
		truncated[2] |= 0x02;
		server.send(truncated, remote.port, remote.address);
	} else if (heldNames.has(question.name)) {
		held.set(question.name, [answer, remote]);
		if (held.size === heldNames.size) allArrived();
	} else {
		server.send(answer, remote.port, remote.address);
	}
});
tcpServer.listen(0, "127.0.0.1");
await once(tcpServer, "listening");
server.bind(tcpServer.address().port, "127.0.0.1");
await once(server, "listening");
const addresses = [`127.0.0.1:${server.address().port}`];
const callbackResolver = new dns.Resolver();
const promiseResolver = new dnsPromises.Resolver();
const otherResolver = new dnsPromises.Resolver();
for (const resolver of [callbackResolver, promiseResolver, otherResolver, dnsPromises]) {
	resolver.setServers(addresses);
}

let watchdog;
try {
	const pendingCallback = callbackQuery(callbackResolver, "resolveTxt", "callback.test");
	const pendingPromise = promiseResolver.resolve("promise.test", "TXT").catch(code);
	const unrelated = otherResolver.resolveTxt("other.test").catch(code);
	const moduleQuery = dnsPromises.resolveTxt
		.call(promiseResolver, "module.test")
		.catch(code);
	await queriesArrived;

	const pending = [pendingCallback, pendingPromise];
	if (!process.argv.includes("--record-cancellation-only")) {
		pending.push(callbackQuery(callbackResolver, "reverse", "127.0.0.1"));
		pending.push(promiseResolver.reverse("127.0.0.1").catch(code));
	}
	for (const resolver of [callbackResolver, promiseResolver]) {
		resolver.cancel();
		resolver.cancel();
	}
	const deadline = new Promise((_, reject) => {
		watchdog = setTimeout(
			() =>
				reject(new Error("Cancellation or resolver reuse waited for a withheld reply")),
			5000,
		);
	});
	const cancelled = await Promise.race([Promise.all(pending), deadline]);
	assert.deepEqual(
		cancelled,
		pending.map(() => "ECANCELLED"),
	);
	const answers = await Promise.race([
		Promise.all([
			callbackQuery(callbackResolver, "resolveTxt", "again.test"),
			promiseResolver.resolveTxt("again.test"),
		]),
		deadline,
	]);
	assert.deepEqual(answers, [[["ok"]], [["ok"]]]);
	clearTimeout(watchdog);

	for (const [answer, remote] of held.values()) {
		await new Promise((resolve, reject) =>
			server.send(answer, remote.port, remote.address, (error) =>
				error ? reject(error) : resolve(),
			),
		);
	}
	assert.deepEqual(await unrelated, [["ok"]]);
	assert.deepEqual(await moduleQuery, [["ok"]]);

	const tcpPending = promiseResolver.resolveTxt("tcp-cancel.test").catch(code);
	await tcpQueryArrived;
	promiseResolver.cancel();
	assert.equal(await tcpPending, "ECANCELLED");
	await Promise.race([
		tcpQueryClosed,
		new Promise((_, reject) => {
			watchdog = setTimeout(
				() => reject(new Error("TCP worker did not close its connection")),
				1500,
			);
		}),
	]);
	clearTimeout(watchdog);
	assert.deepEqual(await promiseResolver.resolveTxt("tcp-ok.test"), [["ok"]]);
	if (!process.argv.includes("--record-cancellation-only")) {
		assert.deepEqual(
			await Promise.all([
				callbackQuery(callbackResolver, "resolveTxt", "tcp-timeout-callback.test"),
				promiseResolver.resolveTxt("tcp-timeout-promise.test").catch(code),
			]),
			["ETIMEOUT", "ETIMEOUT"],
		);
		assert.equal(tcpTimeouts.size, 2);
		assert.ok([...tcpTimeouts.values()].every((attempts) => attempts > 1));
	}
} finally {
	clearTimeout(watchdog);
	for (const socket of tcpSockets) socket.destroy();
	await new Promise((resolve) => tcpServer.close(resolve));
	await new Promise((resolve) => server.close(resolve));
}
console.log("Resolver cancellation PASS");
