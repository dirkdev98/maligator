import { Buffer } from "node:buffer";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { checkByteStream, patternedBytes } from "../web-stream-workloads.mjs";

const parts = Array(16).fill(patternedBytes(64 * 1024));
const blob = new Blob(parts);
const expected = Buffer.concat(parts);

async function run(scale) {
	let checksum = 0;
	for (let round = 0; round < scale; round++) {
		checksum += await checkByteStream(blob.stream(), expected);
	}
	return { operations: (blob.size / 1024) * scale, checksum };
}

await runAsyncRuntimeGapCase("web-stream-blob", run);
