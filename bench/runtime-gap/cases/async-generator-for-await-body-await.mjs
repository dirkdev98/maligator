import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

async function* numbers(count) {
	for (let i = 0; i < count; i++) yield i & 1023;
}

async function run(scale) {
	const operations = 20000 * scale;
	let checksum = 0;
	for await (const value of numbers(operations)) checksum += await value;
	return { checksum: checksum % 1000000007, operations };
}

runAsyncRuntimeGapCase("async-generator-for-await-body-await", run);
