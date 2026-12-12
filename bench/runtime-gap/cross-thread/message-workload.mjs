import { once } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import {
	checkTransferMarker,
	postBuffer,
	receiveMessages,
	sendMessages,
	writeTransferMarker,
} from "./messages.mjs";
import { withWorkers } from "./worker-lifecycle.mjs";

function worker() {
	return new Worker(new URL("./messages-worker.mjs", import.meta.url));
}

export async function benchmarkMessages(id, kind, direction, transferredPort = false) {
	await withWorkers([worker()], async ([thread]) => {
		await once(thread, "message");
		if (transferredPort) {
			const { port1, port2 } = new MessageChannel();
			try {
				const ready = once(port1, "message");
				thread.postMessage({ port: port2 }, [port2]);
				await ready;
				await runAsyncRuntimeGapCase(id, (scale) =>
					runMessages(port1, kind, direction, scale),
				);
			} finally {
				port1.close();
			}
		} else {
			await runAsyncRuntimeGapCase(id, (scale) =>
				runMessages(thread, kind, direction, scale),
			);
		}
	});
}

async function runMessages(target, kind, direction, scale) {
	const count = 8192 * scale;
	const fromWorker = direction === "from-worker";
	let complete;
	const receiving = fromWorker
		? receiveMessages(target, kind, count, () => {
				complete = once(target, "message");
			})
		: undefined;
	target.postMessage({ mode: fromWorker ? "send" : "receive", kind, count });
	const checksum = await (receiving ?? sendMessages(target, kind, count));
	if (fromWorker && (await complete)[0] !== "complete")
		throw new Error("Missing worker completion");
	if (checksum !== (count * (count - 1)) / 2)
		throw new Error("Message checksum mismatch");
	return { operations: count, checksum };
}

export async function benchmarkTransfers(id, bytes) {
	await withWorkers([worker()], async ([thread]) => {
		await once(thread, "message");
		const window = Math.min(64, (8 * 1024 * 1024) / bytes);
		const buffers = Array.from(
			{ length: window },
			() => new Uint8Array(bytes).fill(0x5a).buffer,
		);
		const perScale = bytes === 64 ? 4096 : bytes === 64 * 1024 ? 512 : 128;
		await runAsyncRuntimeGapCase(id, (scale) =>
			runTransfers(thread, buffers, bytes, perScale * scale),
		);
	});
}

async function runTransfers(target, buffers, bytes, count) {
	const window = buffers.length;
	let sent = 0;
	let received = 0;
	let checksum = 0;
	function post(buffer) {
		writeTransferMarker(new DataView(buffer), sent++);
		postBuffer(target, buffer);
	}
	await new Promise((resolve, reject) => {
		function receive(buffer) {
			try {
				const marker = checkTransferMarker(buffer, bytes, received);
				checksum += marker.getUint32(0, true);
				const slot = received++ % window;
				if (sent < count) post(buffer);
				else buffers[slot] = buffer;
				if (received === count) {
					target.off("message", receive);
					resolve();
				}
			} catch (error) {
				target.off("message", receive);
				reject(error);
			}
		}
		target.on("message", receive);
		target.postMessage({ mode: "transfer", count, bytes });
		for (const buffer of buffers) post(buffer);
	});
	if (checksum !== (count * (count - 1)) / 2)
		throw new Error("Transfer checksum mismatch");
	return { operations: bytes === 64 ? count * 2 : (count * 2 * bytes) / 1024, checksum };
}
