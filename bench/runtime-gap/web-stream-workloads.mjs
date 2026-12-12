import { Buffer } from "node:buffer";
import { runAsyncRuntimeGapCase } from "./async-case-runner.mjs";

export function repeatedChunkStream(chunk, count) {
	let sent = 0;
	return new ReadableStream(
		{
			pull(controller) {
				if (sent++ === count) controller.close();
				else controller.enqueue(chunk);
			},
		},
		{ highWaterMark: 4 },
	);
}

export function patternedBytes(length) {
	const bytes = new Uint8Array(length);
	let state = 0x7d394bc2;
	for (let index = 0; index < length; index++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		bytes[index] = (index & 255) < 160 ? index & 15 : state & 255;
	}
	return bytes;
}

export async function checkByteStream(stream, expected) {
	const reader = stream.getReader();
	let offset = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		const end = offset + value.byteLength;
		if (Buffer.compare(value, expected.subarray(offset, end)) !== 0) {
			throw new Error("Unexpected stream bytes");
		}
		offset = end;
	}
	if (offset !== expected.length) throw new Error("Incomplete byte stream");
	return offset;
}

export async function runCompressionRoundTrip(id, format) {
	const chunk = patternedBytes(64 * 1024);
	const chunks = 32;
	const expected = Buffer.concat(Array(chunks).fill(chunk));

	await runAsyncRuntimeGapCase(id, async (scale) => {
		let checksum = 0;
		for (let round = 0; round < scale; round++) {
			const stream = repeatedChunkStream(chunk, chunks)
				.pipeThrough(new CompressionStream(format))
				.pipeThrough(new DecompressionStream(format));
			checksum += await checkByteStream(stream, expected);
		}
		return { operations: (expected.length / 1024) * scale, checksum };
	});
}
