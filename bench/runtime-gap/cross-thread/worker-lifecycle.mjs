import { once } from "node:events";

export async function withWorkers(workers, run) {
	let closing = false;
	const failed = new Promise((_, reject) => {
		for (const worker of workers) {
			worker.on("error", reject);
			worker.on("messageerror", reject);
			worker.on("exit", (code) => {
				if (!closing) reject(new Error(`Worker exited during benchmark (${code})`));
			});
		}
	});
	try {
		return await Promise.race([failed, run(workers)]);
	} finally {
		closing = true;
		await Promise.all(workers.map((worker) => worker.terminate()));
	}
}

export async function request(target, message, transfer) {
	const response = once(target, "message");
	target.postMessage(message, transfer);
	const [value] = await response;
	return value;
}
