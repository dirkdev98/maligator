import { parentPort } from "node:worker_threads";
import {
	checkTransferMarker,
	postBuffer,
	receiveMessages,
	sendMessages,
} from "./messages.mjs";

function echoBuffers(target, count, bytes, finish) {
	let received = 0;
	function echo(buffer) {
		checkTransferMarker(buffer, bytes, received++);
		if (received === count) {
			target.off("message", echo);
			finish();
		}
		postBuffer(target, buffer);
	}
	target.on("message", echo);
}

function listen(target) {
	async function handle({ mode, kind, count, bytes, port }) {
		if (port !== undefined) {
			listen(port);
			return;
		}
		target.off("message", handle);
		const finish = () => target.on("message", handle);
		if (mode === "receive") await receiveMessages(target, kind, count, finish);
		else if (mode === "send") {
			await sendMessages(target, kind, count);
			finish();
			target.postMessage("complete");
		} else echoBuffers(target, count, bytes, finish);
	}
	target.on("message", handle);
	target.postMessage("ready");
}

listen(parentPort);
