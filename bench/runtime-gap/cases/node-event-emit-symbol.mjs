import { EventEmitter } from "node:events";
import { runRuntimeGapCase } from "../case-runner.mjs";

function run(scale) {
	const emitter = new EventEmitter();
	const event = Symbol("data");
	const operations = 8192 * scale;
	let checksum = 0;
	emitter.on(event, (a, b) => {
		checksum += a + b;
	});
	emitter.on(event, (a, b, c) => {
		checksum += c;
	});
	for (let i = 0; i < operations; i++) emitter.emit(event, i & 255, 1, 2);
	return { checksum, operations };
}

runRuntimeGapCase("node-event-emit-symbol", run);
