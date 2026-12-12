import { open } from "node:fs/promises";
import { blockSize, runFileCase, streamChecksum } from "../fs-stream-data.mjs";

const buffer = Buffer.allocUnsafe(blockSize);

await runFileCase("fs-filehandle-read", async ({ data, input, expected }) => {
	const handle = await open(input, "r");
	let bytes = 0;
	let checksum = 0;
	try {
		for (;;) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (!bytesRead) break;
			checksum = streamChecksum(checksum, buffer, bytes, bytesRead);
			bytes += bytesRead;
		}
	} finally {
		await handle.close();
	}
	if (bytes !== data.length || checksum !== expected)
		throw new Error("Incomplete FileHandle read");
	return checksum;
});
