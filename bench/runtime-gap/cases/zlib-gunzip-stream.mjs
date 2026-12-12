import { createGunzip } from "node:zlib";
import { runZlibPipelineCase } from "../zlib-file-workload.mjs";
import { encodeForDecode } from "../zlib-stream-input.mjs";

await runZlibPipelineCase("zlib-gunzip-stream", () => createGunzip(), {
	encodeInput: (data) => encodeForDecode(data, "gzip"),
});
