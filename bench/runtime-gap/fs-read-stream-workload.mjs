import { once } from "node:events";
import { createReadStream } from "node:fs";
import { runFileCase, streamChecksum } from "./fs-stream-data.mjs";

export async function runReadStreamCase(id, options) {
	await runFileCase(id, async ({ data, input, expected }) => {
		const reader = createReadStream(input, options);
		const closed = once(reader, "close");
		let bytes = 0;
		let checksum = 0;
		reader.on("data", (chunk) => {
			checksum = streamChecksum(checksum, chunk, bytes);
			bytes += chunk.length;
		});
		await closed;
		if (bytes !== data.length || checksum !== expected)
			throw new Error("Incomplete read stream");
		return checksum;
	});
}
