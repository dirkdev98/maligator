import { once } from "node:events";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

const workerUrl = new URL("./worker.mjs", import.meta.url);

// Node drains nextTicks and microtasks after every message event.
function traceTurns(port, count) {
	const trace = [];
	return new Promise((resolve) => {
		port.on("message", (value) => {
			trace.push(`m${value}`);
			process.nextTick(() => trace.push(`t${value}`));
			queueMicrotask(() => trace.push(`q${value}`));
			if (value === count - 1) queueMicrotask(() => resolve(trace));
		});
	});
}

function firstBrokenTurn(trace, count) {
	for (let index = 0; index < count; index++) {
		const turn = trace.slice(index * 3, index * 3 + 3).join(" ");
		if (turn !== `m${index} t${index} q${index}`) return `${index}: ${turn}`;
	}
	return trace.length === count * 3 ? "none" : `length ${trace.length}`;
}

async function sameThreadTurns() {
	const { port1, port2 } = new MessageChannel();
	for (let index = 0; index < 4; index++) port2.postMessage(index);
	const trace = await traceTurns(port1, 4);
	console.log("same-thread turns:", trace.join(" "));
	port1.close();
}

// A backlog queued before the port starts is one batch, longer than a single
// stretch of deliveries; Node's own limit is 1000 messages per turn.
async function workerBacklogTurns() {
	const count = 900;
	const { port1, port2 } = new MessageChannel();
	const worker = new Worker(workerUrl, {
		workerData: { role: "backlog", count, port: port2 },
		transferList: [port2],
	});
	await once(worker, "message");
	const trace = await traceTurns(port1, count);
	console.log("worker backlog broken turn:", firstBrokenTurn(trace, count));
	port1.close();
	await worker.terminate();
}

async function workerBurstOrder() {
	const count = 20000;
	const worker = new Worker(workerUrl, { workerData: { role: "burst", count } });
	let next = 0;
	let outOfOrder = 0;
	await new Promise((resolve) => {
		worker.on("message", (value) => {
			if (value === "done") return resolve();
			if (value !== next++) outOfOrder++;
		});
	});
	console.log("worker burst:", next, "messages,", outOfOrder, "out of order");
	await worker.terminate();
}

async function receiveDuringBurst() {
	const { port1, port2 } = new MessageChannel();
	for (let index = 0; index < 6; index++) port2.postMessage(index);
	const seen = [];
	port1.on("message", (value) => {
		seen.push(`m${value}`);
		if (value === 1) seen.push(`r${receiveMessageOnPort(port1)?.message}`);
		if (value === 3) {
			port2.postMessage(6);
			let received;
			while ((received = receiveMessageOnPort(port1)) !== undefined)
				seen.push(`r${received.message}`);
			seen.push("empty");
			port1.close();
		}
	});
	await once(port1, "close");
	console.log("receive during burst:", seen.join(" "));
}

async function closeDuringBurst() {
	const { port1, port2 } = new MessageChannel();
	for (let index = 0; index < 5; index++) port2.postMessage(index);
	const seen = [];
	port1.on("message", (value) => {
		seen.push(`m${value}`);
		if (value === 1) port1.close();
	});
	await once(port1, "close");
	console.log("close during burst:", seen.join(" "));
}

async function peerCloseAfterBurst() {
	const { port1, port2 } = new MessageChannel();
	for (let index = 0; index < 5; index++) port2.postMessage(index);
	port2.close();
	const seen = [];
	port1.on("message", (value) => seen.push(`m${value}`));
	await once(port1, "close");
	console.log("peer close after burst:", seen.join(" "));
}

async function transferDuringBurst() {
	const { port1, port2 } = new MessageChannel();
	const carrier = new MessageChannel();
	for (let index = 0; index < 5; index++) port2.postMessage(index);
	const seen = [];
	port1.on("message", (value) => {
		seen.push(`m${value}`);
		if (value === 1) {
			carrier.port1.postMessage(port1, [port1]);
			port2.postMessage(5);
		}
	});
	const [moved] = await once(carrier.port2, "message");
	moved.on("message", (value) => {
		seen.push(`moved${value}`);
		if (value === 5) moved.close();
	});
	await once(moved, "close");
	carrier.port1.close();
	console.log("transfer during burst:", seen.join(" "));
}

async function transferToWorkerDuringBurst() {
	const { port1, port2 } = new MessageChannel();
	const worker = new Worker(workerUrl, { workerData: { role: "echo" } });
	for (let index = 0; index < 5; index++) port2.postMessage(index);
	const seen = [];
	port1.on("message", (value) => {
		seen.push(`m${value}`);
		if (value === 1) {
			worker.postMessage(port1, [port1]);
			port2.postMessage("last");
		}
	});
	await new Promise((resolve) => {
		worker.on("message", (value) => {
			seen.push(value);
			if (value === "echo last") resolve();
		});
	});
	console.log("transfer to worker during burst:", seen.join(" "));
	port2.close();
	await worker.terminate();
}

await sameThreadTurns();
await workerBacklogTurns();
await workerBurstOrder();
await receiveDuringBurst();
await closeDuringBurst();
await peerCloseAfterBurst();
await transferDuringBurst();
await transferToWorkerDuringBurst();
console.log("done");
