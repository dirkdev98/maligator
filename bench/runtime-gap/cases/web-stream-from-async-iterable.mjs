import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

async function* values(count) {
	for (let index = 0; index < count; index++) yield index & 255;
}

async function run(scale) {
	const operations = 4096 * scale;
	const reader = ReadableStream.from(values(operations)).getReader();
	let count = 0;
	let checksum = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value !== (count++ & 255)) throw new Error("Unexpected iterator value");
		checksum += value;
	}
	if (count !== operations) throw new Error("Incomplete iterator stream");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("web-stream-from-async-iterable", run);
