import { once } from "node:events";
import { createReadStream } from "node:fs";
import { runFileCase, streamChecksum } from "../fs-stream-data.mjs";

async function consume(reader) {
	let bytes = 0;
	let checksum = 0;
	for await (const chunk of reader) {
		checksum = streamChecksum(checksum, chunk, bytes);
		bytes += chunk.length;
	}
	return { bytes, checksum };
}

await runFileCase("fs-read-stream-for-await", async ({ data, input, expected }) => {
	const reader = createReadStream(input);
	const [{ bytes, checksum }] = await Promise.all([
		consume(reader),
		once(reader, "close"),
	]);
	if (bytes !== data.length || checksum !== expected)
		throw new Error("Incomplete read stream");
	return checksum;
});
