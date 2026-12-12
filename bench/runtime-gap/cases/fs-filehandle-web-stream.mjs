import { open } from "node:fs/promises";
import { runFileCase, streamChecksum } from "../fs-stream-data.mjs";

await runFileCase("fs-filehandle-web-stream", async ({ data, input, expected }) => {
	const handle = await open(input, "r");
	let bytes = 0;
	let checksum = 0;
	try {
		const reader = handle.readableWebStream({ type: "bytes" }).getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				checksum = streamChecksum(checksum, value, bytes);
				bytes += value.byteLength;
			}
		} finally {
			reader.releaseLock();
		}
	} finally {
		await handle.close();
	}
	if (bytes !== data.length || checksum !== expected)
		throw new Error("Incomplete Web Stream read");
	return checksum;
});
