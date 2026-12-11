import { IncomingMessage } from "node:http";
import { runRuntimeGapCase } from "../case-runner.mjs";

function onAborted() {}
function onData() {}
function onEnd() {}
function onClose() {}

function run(scale) {
	const request = new IncomingMessage(null);
	const operations = 8192 * scale;
	for (let i = 0; i < operations; i++) {
		request.on("aborted", onAborted);
		request.on("close", onClose);
		request.on("data", onData);
		request.on("end", onEnd);
		request.on("error", onEnd);
		request.removeListener("aborted", onAborted);
		request.removeListener("data", onData);
		request.removeListener("end", onEnd);
		request.removeListener("error", onEnd);
		request.removeListener("close", onClose);
	}
	return { checksum: request.eventNames().length, operations };
}

runRuntimeGapCase("node-http-incoming-listeners", run);
