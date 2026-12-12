import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { patternedBytes } from "../web-stream-workloads.mjs";

const chunk = patternedBytes(4 * 1024);

async function run(scale) {
	const operations = 4096 * scale;
	let sent = 0;
	const source = new ReadableStream({
		type: "bytes",
		pull(controller) {
			const request = controller.byobRequest;
			if (sent === operations) {
				controller.close();
				request.respond(0);
			} else {
				request.view.set(chunk);
				request.view[0] = sent++ & 255;
				request.respond(chunk.length);
			}
		},
	});
	const reader = source.getReader({ mode: "byob" });
	let buffer = new ArrayBuffer(chunk.length);
	let count = 0;
	let checksum = 0;
	for (;;) {
		const view = new Uint8Array(buffer);
		const { done, value } = await reader.read(view);
		if (view.byteLength !== 0) throw new Error("BYOB input view was not detached");
		if (done) break;
		if (
			value.byteLength !== chunk.length ||
			value[0] !== (count++ & 255) ||
			value[chunk.length - 1] !== chunk[chunk.length - 1]
		) {
			throw new Error("Unexpected BYOB chunk");
		}
		buffer = value.buffer;
		checksum += value[0] + value[chunk.length - 1];
	}
	if (count !== operations) throw new Error("Incomplete BYOB stream");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("web-stream-byob", run);
