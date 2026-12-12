import { Buffer } from "node:buffer";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const text = "café € 😀\n".repeat(68) + "end\n";
const chunks = [text + "\ud83d", "\ude00" + text];
const expected = [Buffer.from(text), Buffer.from("😀" + text)];

async function run(scale) {
	const operations = 1024 * scale;
	let sent = 0;
	const source = new ReadableStream({
		pull(controller) {
			if (sent === operations) controller.close();
			else controller.enqueue(chunks[sent++ & 1]);
		},
	});
	const reader = source.pipeThrough(new TextEncoderStream()).getReader();
	let count = 0;
	let checksum = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (Buffer.compare(value, expected[count++ & 1]) !== 0) {
			throw new Error("Unexpected encoded bytes");
		}
		checksum += value.length;
	}
	if (count !== operations) throw new Error("Incomplete encoded stream");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("web-stream-text-encoder", run);
