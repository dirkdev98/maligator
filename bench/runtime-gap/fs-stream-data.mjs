import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsyncRuntimeGapCase } from "./async-case-runner.mjs";

export const blockSize = 64 * 1024;
export const sampleStride = 16 * 1024;
const fileSize = 8 * 1024 * 1024;

export function makePayload() {
	const pattern = Buffer.alloc(4 * blockSize);
	pattern.fill("2026-01-02T03:04:05Z service=web status=200 duration_ms=21\n");
	let seed = 0x5c71ed21;
	for (let base = 0; base < pattern.length; base += sampleStride) {
		for (let offset = base; offset < base + 1024; offset++) {
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			pattern[offset] = seed & 255;
		}
	}
	return Buffer.allocUnsafe(fileSize).fill(pattern);
}

export function streamChecksum(checksum, chunk, offset, length = chunk.byteLength) {
	// Use file offsets so a runtime can partition the same byte stream differently.
	const first = (sampleStride - (offset % sampleStride)) % sampleStride;
	for (let index = first; index < length; index += sampleStride) {
		checksum = Math.imul(checksum ^ chunk[index], 16777619) >>> 0;
	}
	return checksum;
}

export async function runFileCase(id, run, options = {}) {
	const data = makePayload();
	const expected = streamChecksum(0, data, 0);
	options.prepare?.(data);
	const directory = mkdtempSync(join(tmpdir(), "mal-gap-file-"));
	try {
		const input = join(directory, "input");
		const output = join(directory, "output");
		if (options.input !== false)
			writeFileSync(input, options.encodeInput?.(data) ?? data);
		const work = { data, input, output, expected };
		await runAsyncRuntimeGapCase(id, async (scale) => {
			let checksum = 0;
			for (let index = 0; index < scale; index++) checksum += await run(work);
			return {
				operations: (data.length / 1024) * scale,
				get checksum() {
					// The runner reads this after it stops timing. Verify every output byte.
					if (options.checkOutput) {
						const file = readFileSync(output);
						const result = options.decodeOutput?.(file) ?? file;
						if (!result.equals(data))
							throw new Error("Output file differs from input data");
						return streamChecksum(0, result, 0) * scale;
					}
					return checksum;
				},
			};
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
