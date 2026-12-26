// Prints how many MiB the process grows while a DecompressionStream holding a small,
// highly compressed chunk serves a single read.
async function gzipOfZeros(mebibytes) {
	const compressor = new CompressionStream("gzip");
	const writer = compressor.writable.getWriter();
	const chunks = [];
	const drained = (async () => {
		for await (const chunk of compressor.readable) chunks.push(chunk);
	})();
	const zeros = new Uint8Array(1048576);
	for (let i = 0; i < mebibytes; i++) await writer.write(zeros);
	await writer.close();
	await drained;
	const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

const gzip = await gzipOfZeros(128);
const before = process.memoryUsage().rss;
const decompressor = new DecompressionStream("gzip");
decompressor.writable
	.getWriter()
	.write(gzip)
	.catch(() => {});
const reader = decompressor.readable.getReader();
const first = await reader.read();
if (first.done || !first.value?.byteLength)
	throw new Error("Expected decompressed bytes");
await new Promise((resolve) => setTimeout(resolve, 300));
const grown = process.memoryUsage().rss - before;
await reader.cancel();
console.log("RSS delta MiB", Math.round(grown / 1048576));
