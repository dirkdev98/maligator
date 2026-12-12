import { parentPort } from "node:worker_threads";
import { consumeStream, makeSource, streamPatterns } from "./streams.mjs";

let patterns;
parentPort.on("message", async ({ mode, stream, count }) => {
	switch (mode) {
		case "consume":
			parentPort.postMessage(await consumeStream(stream, count));
			break;
		case "prepare":
			patterns = streamPatterns();
			parentPort.postMessage("prepared");
			break;
		case "produce": {
			const source = makeSource(patterns, count, false);
			parentPort.postMessage(source, [source]);
			if (!source.locked)
				throw new Error("Transferred readable was not locked on the sender");
			break;
		}
	}
});
parentPort.postMessage("ready");
