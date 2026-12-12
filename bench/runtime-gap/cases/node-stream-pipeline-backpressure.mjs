import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const { Readable, Writable, promises } = process.getBuiltinModule("node:stream");
const chunk = Buffer.alloc(64 * 1024);

async function run(scale) {
	const operations = 4096 * scale;
	let sent = 0;
	const source = new Readable({
		read() {
			this.push(sent++ < operations ? chunk : null);
		},
	});
	let checksum = 0;
	const sink = new Writable({
		highWaterMark: 1,
		write(data, encoding, callback) {
			checksum += data.length;
			queueMicrotask(callback);
		},
	});
	let drains = 0;
	sink.on("drain", () => drains++);
	await promises.pipeline(source, sink);
	if (checksum !== operations * chunk.length || drains < operations - 1) {
		throw new Error("Incomplete backpressured stream");
	}
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("node-stream-pipeline-backpressure", run);
