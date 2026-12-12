import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { blockSize, runFileCase } from "./fs-stream-data.mjs";

export async function runWriteStreamCase(id, chunkSize, backpressure) {
	let chunks;
	await runFileCase(
		id,
		async ({ data, output }) => {
			const writer = createWriteStream(output, { highWaterMark: blockSize });
			let chunkIndex = 0;
			for (let offset = 0; offset < data.length; offset += chunkSize) {
				const accepted = writer.write(chunks[chunkIndex]);
				chunkIndex = (chunkIndex + 1) % chunks.length;
				if (backpressure && !accepted) await once(writer, "drain");
			}
			const closed = once(writer, "close");
			writer.end();
			await closed;
			if (writer.bytesWritten !== data.length) throw new Error("Incomplete write stream");
			return 0;
		},
		{
			input: false,
			checkOutput: true,
			prepare(data) {
				chunks = [];
				for (let offset = 0; offset < 4 * blockSize; offset += chunkSize) {
					chunks.push(data.subarray(offset, offset + chunkSize));
				}
			},
		},
	);
}
