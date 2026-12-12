import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const text = "café € 😀\n".repeat(68) + "end\n";
const encoded = new TextEncoder().encode(text + "😀" + text);
const chunks = [encoded.subarray(0, 1026), encoded.subarray(1026)];
const expected = [text, "😀" + text];

async function run(scale) {
	const operations = 1024 * scale;
	let sent = 0;
	const source = new ReadableStream({
		pull(controller) {
			if (sent === operations) controller.close();
			else controller.enqueue(chunks[sent++ & 1]);
		},
	});
	const reader = source.pipeThrough(new TextDecoderStream()).getReader();
	let count = 0;
	let checksum = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value !== expected[count++ & 1]) throw new Error("Unexpected decoded text");
		checksum += value.length;
	}
	if (count !== operations) throw new Error("Incomplete decoded stream");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("web-stream-text-decoder", run);
