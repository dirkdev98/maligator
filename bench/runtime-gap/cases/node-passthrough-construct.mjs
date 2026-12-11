import { PassThrough } from "node:stream";
import { runRuntimeGapCase } from "../case-runner.mjs";

function run(scale) {
	const operations = 8192 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const stream = new PassThrough();
		checksum += stream.readableHighWaterMark + stream.writableHighWaterMark;
	}
	return { checksum, operations };
}

runRuntimeGapCase("node-passthrough-construct", run);
