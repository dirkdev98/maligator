// body-parser's shape: feature-test Zstandard, then decode a request body with it.
const zlib = require("node:zlib");
const input = Buffer.from("KLUv/SAFKQAAYWxwaGE=", "base64");
if (!("createZstdDecompress" in zlib))
	throw new Error("node:zlib lacks createZstdDecompress");
const chunks = [];
const stream = zlib.createZstdDecompress();
stream.on("data", (chunk) => chunks.push(chunk));
stream.on("end", () => {
	console.log(
		Buffer.concat(chunks).toString(),
		zlib.zstdDecompressSync(input).toString(),
	);
});
stream.end(input);
