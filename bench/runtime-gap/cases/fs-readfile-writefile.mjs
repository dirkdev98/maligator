import { readFile, writeFile } from "node:fs/promises";
import { runFileCase } from "../fs-stream-data.mjs";

await runFileCase(
	"fs-readfile-writefile",
	async ({ input, output }) => {
		await writeFile(output, await readFile(input));
		return 0;
	},
	{ checkOutput: true },
);
