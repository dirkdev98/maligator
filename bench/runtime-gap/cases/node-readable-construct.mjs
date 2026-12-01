import { Readable } from "node:stream";
import { runRuntimeGapCase } from "../case-runner.mjs";

const options = { highWaterMark: 1024, read() {} };

function run(scale) {
	const operations = 8192 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const stream = new Readable(options);
		checksum += stream.readableHighWaterMark;
	}
	return { checksum, operations };
}

runRuntimeGapCase("node-readable-construct", run);
