import { Buffer } from "node:buffer";
import zlib from "node:zlib";

const text = "Delivery note 77 for Example Orchard Co., left at the side door. ".repeat(
	6,
);
const decoders = [
	["gunzip", zlib.gzipSync, zlib.gunzipSync, zlib.createGunzip, zlib.gunzip],
	["unzip", zlib.gzipSync, zlib.unzipSync, zlib.createUnzip, zlib.unzip],
	["inflate", zlib.deflateSync, zlib.inflateSync, zlib.createInflate, zlib.inflate],
	[
		"inflateRaw",
		zlib.deflateRawSync,
		zlib.inflateRawSync,
		zlib.createInflateRaw,
		zlib.inflateRaw,
	],
	[
		"brotliDecompress",
		zlib.brotliCompressSync,
		zlib.brotliDecompressSync,
		zlib.createBrotliDecompress,
		zlib.brotliDecompress,
	],
	[
		"zstdDecompress",
		zlib.zstdCompressSync,
		zlib.zstdDecompressSync,
		zlib.createZstdDecompress,
		zlib.zstdDecompress,
	],
];
const trailers = {
	junk: Buffer.from("junk"),
	"zstd magic byte": Buffer.from([0x28]),
};
// Gzip treats a zero byte after a member as padding that ends the data.
const padding = {
	zeros: Buffer.alloc(3),
	"zero then junk": Buffer.from("\0junk"),
};
const reject = { rejectGarbageAfterEnd: true };

function describe(error) {
	return `${error.name} ${error.code} ${JSON.stringify(error.message)} ${error.errno}`;
}

function attempt(label, run) {
	try {
		const result = run();
		console.log(label, result.toString() === text ? "text" : `${result.length} bytes`);
	} catch (error) {
		console.log(label, describe(error));
	}
}

function streamed(factory, options, bytes) {
	return new Promise((resolve) => {
		const stream = factory(options);
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("error", (error) => resolve(describe(error)));
		stream.on("end", () => {
			const output = Buffer.concat(chunks);
			resolve(output.toString() === text ? "text" : `${output.length} bytes`);
		});
		stream.end(bytes);
	});
}

for (const [name, compress, decompressSync, create, decompress] of decoders) {
	const data = compress(text);
	attempt(`${name} clean`, () => decompressSync(data, reject));
	attempt(`${name} second stream`, () =>
		decompressSync(Buffer.concat([data, data]), reject),
	);
	for (const [trailer, bytes] of Object.entries(padding)) {
		const input = Buffer.concat([data, bytes]);
		attempt(`${name} ${trailer}`, () => decompressSync(input));
		attempt(`${name} ${trailer} rejected`, () => decompressSync(input, reject));
	}
	for (const [trailer, bytes] of Object.entries(trailers))
		attempt(`${name} ${trailer} rejected`, () =>
			decompressSync(Buffer.concat([data, bytes]), reject),
		);
	attempt(`${name} option type`, () =>
		decompressSync(data, { rejectGarbageAfterEnd: 1 }),
	);
	const padded = Buffer.concat([data, padding.zeros]);
	console.log(`${name} stream with padding`, await streamed(create, {}, padded));
	const junk = Buffer.concat([data, trailers.junk]);
	console.log(`${name} stream rejected`, await streamed(create, reject, junk));
	console.log(
		`${name} callback rejected`,
		await new Promise((resolve) =>
			decompress(junk, reject, (error) => resolve(error ? describe(error) : "no error")),
		),
	);
}

const frame = zlib.zstdCompressSync(text);
console.log(
	"zstd stream partial prefix rejected",
	await streamed(
		zlib.createZstdDecompress,
		reject,
		Buffer.concat([frame, Buffer.from([0x28])]),
	),
);
attempt("compressor option type", () =>
	zlib.gzipSync(text, { rejectGarbageAfterEnd: "yes" }),
);
attempt("compressor accepts the option", () =>
	zlib.gunzipSync(zlib.gzipSync(text, reject)),
);
