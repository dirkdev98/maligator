import { Duplex } from "node:stream";
import { runRuntimeGapCase } from "../case-runner.mjs";

const options = { highWaterMark: 1024, read() {}, write() {} };

function run(scale) {
	const operations = 8192 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const stream = new Duplex(options);
		checksum += stream.readableHighWaterMark + stream.writableHighWaterMark;
	}
	return { checksum, operations };
}

runRuntimeGapCase("node-duplex-construct", run);
