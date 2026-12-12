import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const chunks = [new Uint8Array([37]), new Uint8Array([83])];

async function drain(stream, expectedCount) {
	const reader = stream.getReader();
	let count = 0;
	let checksum = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value !== chunks[count++ & 1]) throw new Error("Unexpected tee chunk");
		checksum += value[0];
	}
	if (count !== expectedCount) throw new Error("Incomplete tee branch");
	return checksum;
}

async function run(scale) {
	const operations = 4096 * scale;
	let sent = 0;
	const source = new ReadableStream({
		pull(controller) {
			if (sent === operations) controller.close();
			else controller.enqueue(chunks[sent++ & 1]);
		},
	});
	const [left, right] = source.tee();
	const [leftSum, rightSum] = await Promise.all([
		drain(left, operations),
		drain(right, operations),
	]);
	return { operations, checksum: leftSum + rightSum };
}

await runAsyncRuntimeGapCase("web-stream-tee", run);
