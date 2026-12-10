import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const { Readable } = process.getBuiltinModule("node:stream");
const chunk = new Uint8Array(64 * 1024);

function source(chunks) {
	let sent = 0;
	return new ReadableStream({
		pull(controller) {
			if (sent++ < chunks) controller.enqueue(chunk);
			else controller.close();
		},
	});
}

async function run(scale) {
	const operations = 4096 * scale;
	let checksum = 0;
	for await (const data of Readable.fromWeb(source(operations))) checksum += data.length;
	if (checksum !== operations * chunk.length) throw new Error("Incomplete stream");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("node-stream-from-web", run);
