import { parentPort } from "node:worker_threads";

parentPort.on("message", (message) => {
	if (message === "readable") {
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue("a");
				controller.enqueue({ n: 1 });
				controller.close();
			},
		});
		parentPort.postMessage(stream, [stream]);
	} else if (message === "writable") {
		const written = [];
		const stream = new WritableStream({
			write(chunk) {
				written.push(chunk);
			},
			close() {
				parentPort.postMessage(written);
			},
		});
		parentPort.postMessage(stream, [stream]);
	}
});
