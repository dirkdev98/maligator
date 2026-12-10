// This worker never names a stream global, so it relies on the link to define the
// members of the streams it receives.
import { parentPort } from "node:worker_threads";

async function readAll(stream) {
	const reader = stream.getReader();
	const chunks = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return chunks;
		chunks.push(value);
	}
}

function describeError(error) {
	return {
		name: error?.name,
		message: error?.message,
		isTypeError: error instanceof TypeError,
		isDOMException: error instanceof DOMException,
	};
}

let release;

parentPort.on("message", async (message) => {
	switch (message.kind) {
		case "sum": {
			let bytes = 0;
			let checksum = 0;
			for (const chunk of await readAll(message.stream)) {
				bytes += chunk.byteLength;
				checksum += chunk[0];
			}
			parentPort.postMessage({ bytes, checksum });
			break;
		}
		case "write": {
			const writer = message.stream.getWriter();
			await writer.write("x");
			await writer.write({ a: 1 });
			await writer.close();
			parentPort.postMessage("written");
			break;
		}
		case "transform": {
			const { readable, writable } = message.stream;
			const writer = writable.getWriter();
			writer.write("hi");
			writer.write("there");
			writer.close();
			parentPort.postMessage(await readAll(readable));
			break;
		}
		case "cancel": {
			const reader = message.stream.getReader();
			await reader.read();
			await reader.cancel("bye");
			parentPort.postMessage("cancelled");
			break;
		}
		case "fail": {
			try {
				await message.stream.getReader().read();
				parentPort.postMessage({ name: "none" });
			} catch (error) {
				parentPort.postMessage(describeError(error));
			}
			break;
		}
		case "abort": {
			await message.stream.getWriter().abort("why");
			parentPort.postMessage("aborted");
			break;
		}
		case "hold": {
			const reader = message.stream.getReader();
			const go = new Promise((resolve) => (release = resolve));
			parentPort.postMessage("holding");
			await go;
			for (let index = 0; index < 5; index++) await reader.read();
			parentPort.postMessage("read");
			break;
		}
		case "go":
			release();
			break;
		case "return":
			parentPort.postMessage({ stream: message.stream }, [message.stream]);
			break;
	}
});
