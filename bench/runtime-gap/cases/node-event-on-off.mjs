import { EventEmitter } from "node:events";
import { runRuntimeGapCase } from "../case-runner.mjs";

function receive() {}

function run(scale) {
	const emitter = new EventEmitter();
	const operations = 8192 * scale;
	emitter.on("close", receive);
	for (let i = 0; i < operations; i++) {
		emitter.on("data", receive);
		emitter.off("data", receive);
	}
	const names = emitter.eventNames();
	return { checksum: names.length === 1 && names[0] === "close" ? 1 : -1, operations };
}

runRuntimeGapCase("node-event-on-off", run);
