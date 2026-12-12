import { execFileSync } from "node:child_process";

export function encodeForDecode(data, codec) {
	// Use one encoder for every host so decoding does the same work even when their
	// compressor libraries choose different bitstreams for identical options.
	const node = process.env.MAL_RUNTIME_GAP_NODE ?? "node";
	return execFileSync(
		node,
		[
			"-e",
			`const fs = require("node:fs"), zlib = require("node:zlib");
			const data = fs.readFileSync(0);
			const output = process.argv[1] === "gzip"
				? zlib.gzipSync(data)
				: zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
			fs.writeFileSync(1, output);`,
			codec,
		],
		{ input: data, maxBuffer: data.length },
	);
}
