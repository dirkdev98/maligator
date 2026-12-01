import { EventEmitter } from "node:events";
import { runRuntimeGapCase } from "../case-runner.mjs";

function run(scale) {
	const emitter = new EventEmitter();
	const operations = 8192 * scale;
	let checksum = 0;
	emitter.on("data", (value) => {
		checksum += value;
	});
	for (let i = 0; i < operations; i++) emitter.emit("data", i & 255);
	return { checksum, operations };
}

runRuntimeGapCase("node-event-emit", run);
