import { parentPort } from "node:worker_threads";
import { consumeRing, pingPong } from "./atomics.mjs";

parentPort.on("message", ({ mode, state, count }) => {
	const checksum =
		mode === "ring" ? consumeRing(state, count) : pingPong(state, count, false);
	parentPort.postMessage(checksum);
});
parentPort.postMessage("ready");
