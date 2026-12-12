import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { repeatedChunkStream } from "../web-stream-workloads.mjs";

const text = "café € 😀\n".repeat(68) + "end\n";
const chunk = new TextEncoder().encode(text);
const chunks = 256;
const expected = text.repeat(chunks);

async function run(scale) {
	let checksum = 0;
	for (let round = 0; round < scale; round++) {
		const body = await new Response(repeatedChunkStream(chunk, chunks)).text();
		if (body !== expected) throw new Error("Unexpected response text");
		checksum += body.length;
	}
	return { operations: ((chunk.length * chunks) / 1024) * scale, checksum };
}

await runAsyncRuntimeGapCase("web-stream-response-text", run);
