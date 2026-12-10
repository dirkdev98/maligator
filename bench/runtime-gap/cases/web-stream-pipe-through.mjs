import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const chunk = new Uint8Array(64 * 1024);

function source(chunks) {
	let sent = 0;
	return new ReadableStream(
		{
			pull(controller) {
				if (sent++ < chunks) controller.enqueue(chunk);
				else controller.close();
			},
		},
		{ highWaterMark: 4 },
	);
}

async function run(scale) {
	const operations = 4096 * scale;
	let checksum = 0;
	const sink = new WritableStream({
		write(data) {
			checksum += data.byteLength;
		},
	});
	await source(operations).pipeThrough(new TransformStream()).pipeTo(sink);
	if (checksum !== operations * chunk.length) throw new Error("Incomplete stream");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("web-stream-pipe-through", run);
