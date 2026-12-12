import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

function increment() {
	return new TransformStream({
		transform(value, controller) {
			controller.enqueue(value + 1);
		},
	});
}

async function run(scale) {
	const operations = 4096 * scale;
	let sent = 0;
	const source = new ReadableStream({
		pull(controller) {
			if (sent === operations) controller.close();
			else controller.enqueue(sent++ & 255);
		},
	});
	let count = 0;
	let checksum = 0;
	const sink = new WritableStream({
		write(value) {
			if (value !== (count++ & 255) + 3) throw new Error("Unexpected transformed value");
			checksum += value;
		},
	});
	await source
		.pipeThrough(increment())
		.pipeThrough(increment())
		.pipeThrough(increment())
		.pipeTo(sink);
	if (count !== operations) throw new Error("Incomplete transform chain");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("web-stream-transform-chain", run);
