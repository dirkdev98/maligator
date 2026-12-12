import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { runFileCase } from "../fs-stream-data.mjs";

await runFileCase(
	"fs-stream-copy",
	async ({ input, output }) => {
		await pipeline(createReadStream(input), createWriteStream(output));
		return 0;
	},
	{ checkOutput: true },
);
