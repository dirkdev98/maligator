import { Buffer } from "node:buffer";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { patternedBytes, repeatedChunkStream } from "../web-stream-workloads.mjs";

const chunk = patternedBytes(64 * 1024);
const chunks = 16;
const expected = Buffer.concat(Array(chunks).fill(chunk));

async function run(scale) {
	let checksum = 0;
	for (let round = 0; round < scale; round++) {
		const bytes = await new Response(repeatedChunkStream(chunk, chunks)).arrayBuffer();
		if (Buffer.compare(new Uint8Array(bytes), expected) !== 0) {
			throw new Error("Unexpected response bytes");
		}
		checksum += bytes.byteLength;
	}
	return { operations: (expected.length / 1024) * scale, checksum };
}

await runAsyncRuntimeGapCase("web-stream-response-array-buffer", run);
