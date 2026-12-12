import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { runFileCase } from "./fs-stream-data.mjs";

export async function runZlibPipelineCase(id, createTransform, options) {
	await runFileCase(
		id,
		async ({ input, output }) => {
			await pipeline(
				createReadStream(input),
				createTransform(),
				createWriteStream(output),
			);
			return 0;
		},
		{ checkOutput: true, ...options },
	);
}
