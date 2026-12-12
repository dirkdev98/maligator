import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const { IncomingMessage } = process.getBuiltinModule("node:http");
const { Socket } = process.getBuiltinModule("node:net");
const chunk = Buffer.alloc(16 * 1024, 3);

async function run(scale) {
	const operations = 4096 * scale;
	let remaining = operations;
	const request = new IncomingMessage(new Socket());
	// Feed the body at the push boundary to keep socket reads out of the timing.
	request._read = function () {
		if (remaining-- === 0) this.complete = true;
		this.push(this.complete ? null : chunk);
	};
	let count = 0;
	let checksum = 0;
	for await (const data of request) {
		count++;
		checksum += data.length;
	}
	if (count !== operations || checksum !== operations * chunk.length) {
		throw new Error(`Incomplete request body: ${count} deliveries, checksum ${checksum}`);
	}
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("node-http-incoming-iterate", run);
