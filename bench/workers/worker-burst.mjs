import { performance } from "node:perf_hooks";
import { MessageChannel, Worker, parentPort, workerData } from "node:worker_threads";

function post(port, mode, count) {
	for (let index = 0; index < count; index++) {
		if (mode === "transfer") {
			const bytes = new Uint8Array(64);
			bytes[0] = index & 255;
			port.postMessage(bytes.buffer, [bytes.buffer]);
			if (bytes.buffer.byteLength !== 0) throw new Error("transfer failed to detach");
		} else if (mode === "string") {
			port.postMessage("v" + (index & 255));
		} else if (mode === "object") {
			port.postMessage({ index, next: index + 1 });
		} else {
			port.postMessage(index);
		}
	}
}

function receive(port, mode, count) {
	let index = 0;
	let checksum = 0;
	return new Promise((resolve) => {
		port.on("message", (value) => {
			if (mode === "transfer") {
				if (value.byteLength !== 64 || new Uint8Array(value)[0] !== (index & 255))
					throw new Error("transfer payload mismatch: " + index);
			} else if (mode === "string") {
				if (value !== "v" + (index & 255)) throw new Error("string mismatch: " + index);
			} else if (mode === "object") {
				if (value.index !== index || value.next !== index + 1)
					throw new Error("object mismatch: " + index);
			} else if (value !== index) {
				throw new Error("number mismatch: " + index);
			}
			checksum = (checksum + index) | 0;
			if (++index === count) resolve(checksum);
		});
	});
}

async function send() {
	const { port, mode, count } = workerData;
	await new Promise((resolve) => {
		parentPort.once("message", resolve);
		parentPort.postMessage("ready");
	});
	post(port, mode, count);
	port.close();
	parentPort.close();
}

async function drain() {
	const { port, mode, count } = workerData;
	const done = receive(port, mode, count);
	parentPort.postMessage("ready");
	const checksum = await done;
	parentPort.postMessage(checksum);
	port.close();
	parentPort.close();
}

async function main() {
	const direction = process.argv[2];
	const mode = process.argv[3];
	const count = Number(process.argv[4]);
	if (
		!["up", "down"].includes(direction) ||
		!["transfer", "number", "string", "object"].includes(mode) ||
		!Number.isSafeInteger(count) ||
		count < 1 ||
		count > 4_000_000
	)
		throw new Error("invalid worker burst workload");
	const { port1, port2 } = new MessageChannel();
	const worker = new Worker(new URL("./worker-burst.mjs", import.meta.url), {
		workerData: { direction, mode, count, port: port2 },
		transferList: [port2],
	});
	const exited = new Promise((resolve, reject) => {
		worker.on("error", reject);
		worker.on("exit", resolve);
	});
	let checksum;
	let start;
	if (direction === "up") {
		await new Promise((resolve) => worker.once("message", resolve));
		const done = receive(port1, mode, count);
		start = performance.now();
		worker.postMessage("go");
		checksum = await done;
	} else {
		[checksum, start] = await new Promise((resolve) => {
			worker.once("message", (ready) => {
				if (ready !== "ready") throw new Error("unexpected worker startup message");
				worker.once("message", (value) => resolve([value, start]));
				const start = performance.now();
				post(port1, mode, count);
			});
		});
	}
	const elapsedMs = performance.now() - start;
	port1.close();
	if ((await exited) !== 0) throw new Error("worker exited unsuccessfully");
	console.log(JSON.stringify({ direction, mode, count, checksum, elapsedMs }));
}

if (workerData === null || workerData === undefined) await main();
else if (workerData.direction === "up") await send();
else await drain();
