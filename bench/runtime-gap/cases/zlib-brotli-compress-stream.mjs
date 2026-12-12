import { brotliDecompressSync, constants, createBrotliCompress } from "node:zlib";
import { runZlibPipelineCase } from "../zlib-file-workload.mjs";

await runZlibPipelineCase(
	"zlib-brotli-compress-stream",
	() => createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
	{ decodeOutput: brotliDecompressSync },
);
