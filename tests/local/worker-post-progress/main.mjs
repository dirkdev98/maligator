import { once } from "node:events";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

function mixedInbox() {
	const { port1, port2 } = new MessageChannel();
	const values = [
		undefined,
		null,
		false,
		true,
		-0,
		NaN,
		-Infinity,
		"café",
		"←😀\ud800",
		"long value".repeat(12),
	];
	const payload = new Uint8Array(64);
	payload[1] = 241;
	payload[63] = 63;
	for (const value of values) port1.postMessage(value);
	port1.postMessage(payload.buffer, [payload.buffer]);
	if (payload.byteLength !== 0) throw new Error("the original view was not detached");
	port1.postMessage({ afterTransfer: true });
	for (const value of values) {
		const received = receiveMessageOnPort(port2);
		if (received === undefined || !Object.is(received.message, value)) {
			throw new Error("primitive value or queue order changed");
		}
	}
	const buffer = receiveMessageOnPort(port2).message;
	const bytes = new Uint8Array(buffer);
	if (bytes.length !== 64 || bytes[1] !== 241 || bytes[63] !== 63)
		throw new Error("the receiving buffer lost its bytes");
	if (!receiveMessageOnPort(port2).message.afterTransfer || receiveMessageOnPort(port2))
		throw new Error("the transfer changed queue order");
	port1.close();
	port2.close();
	console.log("mixed inbox preserved");
}

async function blockedPeer() {
	const count = 8192;
	const { port1, port2 } = new MessageChannel();
	const gate = new Int32Array(new SharedArrayBuffer(8));
	const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
		workerData: { port: port2, gate, count },
		transferList: [port2],
	});
	const exited = once(worker, "exit");
	const [ready] = await once(worker, "message");
	if (ready !== "ready") throw new Error("the worker did not bind its port");
	port1.start();
	for (let index = 0; index < count; index++) port1.postMessage(index);
	Atomics.store(gate, 0, 1);
	Atomics.notify(gate, 0);
	Atomics.wait(gate, 1, 0);
	for (let index = 0; index < count; index++) {
		if (receiveMessageOnPort(port1)?.message !== -1 - index)
			throw new Error("the main isolate lost a message during its wait");
	}
	if (receiveMessageOnPort(port1) !== undefined) throw new Error("unexpected reply");
	if ((await exited)[0] !== 0) throw new Error("worker did not drain its queue");
	port1.close();
	console.log("both blocked receivers drained");
}

if (process.env.WORKER_PROGRESS_CASE === "mixed") mixedInbox();
else await blockedPeer();
