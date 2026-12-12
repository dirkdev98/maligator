import { gunzipSync, gzipSync } from "node:zlib";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { makePayload, streamChecksum } from "../fs-stream-data.mjs";

const data = makePayload();

await runAsyncRuntimeGapCase("zlib-gzip-sync-roundtrip", (scale) => {
	let result;
	for (let index = 0; index < scale; index++) result = gunzipSync(gzipSync(data));
	return {
		operations: (data.length / 1024) * scale,
		get checksum() {
			if (!result.equals(data))
				throw new Error("Gzip round trip differs from input data");
			return streamChecksum(0, result, 0) * scale;
		},
	};
});
