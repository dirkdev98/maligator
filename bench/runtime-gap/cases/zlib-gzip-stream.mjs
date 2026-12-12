import { createGzip, gunzipSync } from "node:zlib";
import { runZlibPipelineCase } from "../zlib-file-workload.mjs";

await runZlibPipelineCase("zlib-gzip-stream", () => createGzip(), {
	decodeOutput: gunzipSync,
});
