import { createBrotliDecompress } from "node:zlib";
import { runZlibPipelineCase } from "../zlib-file-workload.mjs";
import { encodeForDecode } from "../zlib-stream-input.mjs";

await runZlibPipelineCase(
	"zlib-brotli-decompress-stream",
	() => createBrotliDecompress(),
	{
		encodeInput: (data) => encodeForDecode(data, "brotli"),
	},
);
