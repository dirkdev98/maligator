import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

async function run(scale) {
	const operations = 4096 * scale;
	const highWaterMark = 4;
	let count = 0;
	let checksum = 0;
	let pressureEvents = 0;
	const writer = new WritableStream(
		{
			async write(value) {
				await Promise.resolve();
				if (value !== (count++ & 255)) throw new Error("Unexpected write");
				checksum += value;
			},
		},
		{ highWaterMark },
	).getWriter();
	let lastWrite;
	for (let index = 0; index < operations; index++) {
		lastWrite = writer.write(index & 255);
		if (writer.desiredSize === 0) {
			pressureEvents++;
			await writer.ready;
			if (writer.desiredSize <= 0) throw new Error("Writer resumed under backpressure");
		}
	}
	await lastWrite;
	await writer.close();
	if (count !== operations) throw new Error("Incomplete writable stream");
	if (pressureEvents !== operations - highWaterMark + 1) {
		throw new Error("Unexpected backpressure count");
	}
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("web-stream-writable-backpressure", run);
