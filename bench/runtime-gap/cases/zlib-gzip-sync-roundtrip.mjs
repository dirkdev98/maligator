import { gunzipSync, gzipSync } from "node:zlib";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";
import { makePayload, streamChecksum } from "../fs-stream-data.mjs";

const data = makePayload();

await runAsyncRuntimeGapCase("zlib-gzip-sync-roundtrip", (scale) => {
	let compressed;
	let result;
	for (let index = 0; index < scale; index++) {
		compressed = gzipSync(data);
		result = gunzipSync(compressed);
	}
	return {
		operations: (data.length / 1024) * scale,
		get checksum() {
			if (
				compressed[0] !== 0x1f ||
				compressed[1] !== 0x8b ||
				compressed.length >= data.length
			)
				throw new Error("Gzip did not compress the payload");
			if (!result.equals(data))
				throw new Error("Gzip round trip differs from input data");
			return streamChecksum(0, result, 0) * scale;
		},
	};
});
