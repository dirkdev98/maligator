import { Buffer } from "node:buffer";
import { promisify } from "node:util";
import zlib from "node:zlib";

const { constants } = zlib;
const text = "Invoice 1042 for Example Garden Supplies, due on delivery. ".repeat(40);
const dictionary = Buffer.from(
	"Invoice for Example Garden Supplies, due on delivery. Payment terms apply.",
);
// Frames Node 26 produced from `text`: level 19 with a checksum, with `dictionary`
// and no dictionary id, and without a content size.
const nodeFrames = {
	checksummed: Buffer.from(
		"KLUv/WQ4CP0BALJDDRKQzwGg58cOIoCp45t45s/1xxwPmfZ1r9mjfFt2UNu9OW16bEbVeb8JFTansp0UMd7LyRtRAQCrD+8rKKHjWIc=",
		"base64",
	),
	dictionary: Buffer.from("KLUv/WA4CI0AACAxMDQyAwD68OoDpIjUEAEI", "base64"),
	unsized: Buffer.from(
		"KLUv/QAQJQIAtANJbnZvaWNlIDEwNDIgZm9yIEV4YW1wbGUgR2FyZGVuIFN1cHBsaWVzLCBkdWUgb24gZGVsaXZlcnkuIAEAqw/vKyg=",
		"base64",
	),
};

function describe(error) {
	return `${error.name} ${error.code} ${JSON.stringify(error.message)} ${error.errno}`;
}

function attempt(label, run) {
	try {
		console.log(label, run());
	} catch (error) {
		console.log(label, describe(error));
	}
}

function decoded(buffer) {
	return buffer.toString() === text ? "text" : `${buffer.length} bytes`;
}

/** Frame header descriptor flags, which do not depend on the encoder's choices. */
function frameFlags(frame) {
	const descriptor = frame[4];
	return `checksum=${(descriptor & 4) !== 0} dictionaryId=${(descriptor & 3) !== 0}`;
}

function collect(stream, write) {
	return new Promise((resolve) => {
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("error", (error) => resolve(describe(error)));
		stream.on("end", () => resolve(Buffer.concat(chunks)));
		write(stream);
	});
}

function writeInPieces(bytes, size) {
	return (stream) => {
		for (let offset = 0; offset < bytes.length; offset += size)
			stream.write(bytes.subarray(offset, offset + size));
		stream.end();
	};
}

const names = [
	"ZstdCompress",
	"ZstdDecompress",
	"createZstdCompress",
	"createZstdDecompress",
	"zstdCompress",
	"zstdCompressSync",
	"zstdDecompress",
	"zstdDecompressSync",
];
console.log(
	names.map((name) => `${name}=${typeof zlib[name]}/${zlib[name].length}`).join(" "),
);

for (const [name, frame] of Object.entries(nodeFrames)) {
	attempt(`node frame ${name}`, () =>
		decoded(zlib.zstdDecompressSync(frame, name === "dictionary" ? { dictionary } : {})),
	);
}
attempt("node frame needs its dictionary", () =>
	decoded(zlib.zstdDecompressSync(nodeFrames.dictionary)),
);
const tampered = Buffer.from(nodeFrames.checksummed);
tampered[tampered.length - 1] ^= 1;
attempt("wrong checksum", () => decoded(zlib.zstdDecompressSync(tampered)));

const inputs = [
	["string", text],
	["Buffer", Buffer.from(text)],
	["Uint8Array", new TextEncoder().encode(text)],
	["DataView", new DataView(new TextEncoder().encode(text).buffer)],
	["ArrayBuffer", new TextEncoder().encode(text).buffer],
];
for (const [kind, input] of inputs) {
	const frame = zlib.zstdCompressSync(input);
	console.log(
		`sync ${kind}`,
		frame.length < text.length,
		decoded(zlib.zstdDecompressSync(frame)),
	);
}

for (const level of [-5, 22]) {
	const frame = zlib.zstdCompressSync(text, {
		params: { [constants.ZSTD_c_compressionLevel]: level },
	});
	console.log(`level ${level}`, decoded(zlib.zstdDecompressSync(frame)));
}
const flagged = zlib.zstdCompressSync(text, {
	params: {
		[constants.ZSTD_c_checksumFlag]: true,
		[constants.ZSTD_c_strategy]: constants.ZSTD_btultra2,
	},
});
console.log(
	"checksum param",
	frameFlags(flagged),
	decoded(zlib.zstdDecompressSync(flagged)),
);
console.log("default flags", frameFlags(zlib.zstdCompressSync(text)));
attempt("worker threads", () =>
	decoded(
		zlib.zstdDecompressSync(
			zlib.zstdCompressSync(text, { params: { [constants.ZSTD_c_nbWorkers]: 2 } }),
		),
	),
);
attempt("pledged size", () =>
	decoded(
		zlib.zstdDecompressSync(zlib.zstdCompressSync(text, { pledgedSrcSize: text.length })),
	),
);
attempt(
	"pledged size mismatch",
	() => zlib.zstdCompressSync(text, { pledgedSrcSize: 5 }).length,
);
const withDictionary = zlib.zstdCompressSync(text, { dictionary });
console.log(
	"dictionary round trip",
	withDictionary.length < zlib.zstdCompressSync(text).length,
	decoded(
		zlib.zstdDecompressSync(withDictionary, {
			dictionary: new Uint8Array(dictionary).buffer,
		}),
	),
);
attempt("both frames", () => {
	const frame = zlib.zstdCompressSync(text);
	return (
		zlib.zstdDecompressSync(Buffer.concat([frame, frame])).length === 2 * text.length
	);
});
const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
attempt("skippable frame", () =>
	decoded(zlib.zstdDecompressSync(Buffer.concat([skippable, nodeFrames.unsized]))),
);
attempt("trailing garbage", () =>
	decoded(
		zlib.zstdDecompressSync(
			Buffer.concat([nodeFrames.unsized, Buffer.from("not a frame")]),
		),
	),
);
attempt("short trailing bytes", () =>
	decoded(
		zlib.zstdDecompressSync(
			Buffer.concat([nodeFrames.unsized, Buffer.from([0x28, 0xb5])]),
		),
	),
);
attempt("garbage between frames", () =>
	decoded(
		zlib.zstdDecompressSync(
			Buffer.concat([nodeFrames.unsized, Buffer.from("junk"), nodeFrames.unsized]),
		),
	),
);
attempt("not zstd", () =>
	zlib.zstdDecompressSync(Buffer.from("plain text, not a frame")),
);
attempt("truncated", () =>
	zlib.zstdDecompressSync(nodeFrames.checksummed.subarray(0, 40)),
);
attempt("truncated header", () =>
	zlib.zstdDecompressSync(nodeFrames.checksummed.subarray(0, 3)),
);
attempt("empty", () => zlib.zstdDecompressSync(Buffer.alloc(0)));
attempt(
	"truncated without finishing",
	() =>
		zlib.zstdDecompressSync(nodeFrames.checksummed.subarray(0, 40), {
			finishFlush: constants.ZSTD_e_continue,
		}).length,
);
attempt("maxOutputLength", () =>
	zlib.zstdDecompressSync(nodeFrames.unsized, { maxOutputLength: 100 }),
);
attempt("maxOutputLength compress", () =>
	zlib.zstdCompressSync(text, { maxOutputLength: 10 }),
);
attempt("info", () => {
	const result = zlib.zstdDecompressSync(nodeFrames.unsized, { info: true });
	return `${decoded(result.buffer)} ${result.engine instanceof zlib.ZstdDecompress} ${result.engine.bytesWritten}`;
});

// The frame records its content size, which exceeds a 2^19-byte window.
const wide = Buffer.alloc(600_000, "fictional ledger entry ");
const wideFrame = zlib.zstdCompressSync(wide, {
	params: { [constants.ZSTD_c_windowLog]: 20, [constants.ZSTD_c_compressionLevel]: 1 },
});
attempt("window within limit", () =>
	zlib
		.zstdDecompressSync(wideFrame, { params: { [constants.ZSTD_d_windowLogMax]: 20 } })
		.equals(wide),
);
attempt("window over limit", () =>
	zlib.zstdDecompressSync(wideFrame, { params: { [constants.ZSTD_d_windowLogMax]: 19 } }),
);

const invalid = [
	["unknown parameter", () => zlib.zstdCompressSync(text, { params: { 999: 1 } })],
	["named parameter", () => zlib.zstdCompressSync(text, { params: { level: 1 } })],
	[
		"decoder parameter id",
		() => zlib.zstdDecompressSync(nodeFrames.unsized, { params: { 101: 1 } }),
	],
	[
		"string value",
		() =>
			zlib.zstdCompressSync(text, {
				params: { [constants.ZSTD_c_compressionLevel]: "3" },
			}),
	],
	[
		"refused value",
		() => zlib.zstdCompressSync(text, { params: { [constants.ZSTD_c_windowLog]: 5 } }),
	],
	["refused id", () => zlib.zstdCompressSync(text, { params: { 300: 1 } })],
	[
		"refused decoder value",
		() =>
			zlib.zstdDecompressSync(nodeFrames.unsized, {
				params: { [constants.ZSTD_d_windowLogMax]: 40 },
			}),
	],
	["pledged string", () => zlib.zstdCompressSync(text, { pledgedSrcSize: "5" })],
	["pledged fraction", () => zlib.zstdCompressSync(text, { pledgedSrcSize: 1.5 })],
	["pledged negative", () => zlib.zstdCompressSync(text, { pledgedSrcSize: -1 })],
	["dictionary type", () => zlib.zstdCompressSync(text, { dictionary: "words" })],
	["flush range", () => zlib.zstdCompressSync(text, { flush: 3 })],
	[
		"finishFlush range",
		() => zlib.zstdDecompressSync(nodeFrames.unsized, { finishFlush: 3 }),
	],
	["chunkSize range", () => zlib.createZstdCompress({ chunkSize: 10 })],
	["input type", () => zlib.zstdCompressSync(42)],
	[
		"parameter before chunk size",
		() => zlib.zstdCompressSync(text, { chunkSize: 1, params: { 999: 1 } }),
	],
	["stream construction", () => zlib.createZstdDecompress({ params: { 101: 1 } })],
	[
		"callback construction",
		() => zlib.zstdCompress(text, { params: { 999: 1 } }, () => {}),
	],
];
for (const [label, run] of invalid) attempt(label, run);

const compressor = zlib.createZstdCompress();
console.log(
	"stream shape",
	compressor instanceof zlib.ZstdCompress,
	"params" in compressor,
	typeof compressor.reset,
);
compressor.destroy();

const compressAsync = promisify(zlib.zstdCompress);
const decompressAsync = promisify(zlib.zstdDecompress);
console.log("promisified", decoded(await decompressAsync(await compressAsync(text))));
await new Promise((resolve) =>
	zlib.zstdCompress(
		text,
		{ params: { [constants.ZSTD_c_compressionLevel]: 7 } },
		(error, frame) => {
			console.log("callback compress", error, decoded(zlib.zstdDecompressSync(frame)));
			resolve();
		},
	),
);
await new Promise((resolve) =>
	zlib.zstdDecompress(Buffer.from("plain text, not a frame"), (error, result) => {
		console.log("callback error", describe(error), result);
		resolve();
	}),
);
await new Promise((resolve) =>
	zlib.zstdDecompress(nodeFrames.unsized, { maxOutputLength: 10 }, (error) => {
		console.log("callback maxOutputLength", describe(error));
		resolve();
	}),
);

const streamed = await collect(
	new zlib.ZstdCompress({ chunkSize: 64 }),
	writeInPieces(Buffer.from(text), 333),
);
console.log("stream compress", decoded(zlib.zstdDecompressSync(streamed)));
const threaded = await collect(
	zlib.createZstdCompress({ params: { [constants.ZSTD_c_nbWorkers]: 2 } }),
	writeInPieces(Buffer.from(text), 333),
);
console.log("stream compress with workers", decoded(zlib.zstdDecompressSync(threaded)));
console.log(
	"stream decompress",
	decoded(
		await collect(
			zlib.createZstdDecompress({ chunkSize: 64 }),
			writeInPieces(nodeFrames.checksummed, 7),
		),
	),
);
console.log(
	"stream separate frames",
	(
		await collect(
			zlib.createZstdDecompress(),
			writeInPieces(Buffer.concat([nodeFrames.unsized, nodeFrames.unsized]), 50),
		)
	).length ===
		2 * text.length,
);
console.log(
	"stream corrupt",
	await collect(zlib.createZstdDecompress(), (stream) =>
		stream.end(Buffer.from("plain text, not a frame")),
	),
);
console.log(
	"stream truncated",
	await collect(zlib.createZstdDecompress(), (stream) =>
		stream.end(nodeFrames.checksummed.subarray(0, 40)),
	),
);
console.log(
	"stream ignores maxOutputLength",
	decoded(
		await collect(zlib.createZstdDecompress({ maxOutputLength: 50 }), (stream) =>
			stream.end(nodeFrames.unsized),
		),
	),
);
console.log(
	"stream window over limit",
	await collect(
		zlib.createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 19 } }),
		(stream) => stream.end(wideFrame),
	),
);
console.log(
	"stream dictionary",
	decoded(
		await collect(zlib.createZstdDecompress({ dictionary }), (stream) =>
			stream.end(nodeFrames.dictionary),
		),
	),
);

const flushed = zlib.createZstdCompress();
const flushedChunks = [];
flushed.on("data", (chunk) => flushedChunks.push(chunk));
flushed.write("first part, ");
await new Promise((resolve) => flushed.flush(resolve));
const partial = Buffer.concat(flushedChunks);
const partialText = await new Promise((resolve) => {
	const decoder = zlib.createZstdDecompress();
	const out = [];
	decoder.on("data", (chunk) => out.push(chunk));
	decoder.write(partial, () =>
		setImmediate(() => resolve(Buffer.concat(out).toString())),
	);
});
console.log("flush makes earlier input decodable", JSON.stringify(partialText));
await new Promise((resolve) => {
	flushed.on("end", resolve);
	flushed.end("second part");
});
console.log(
	"after flush",
	JSON.stringify(zlib.zstdDecompressSync(Buffer.concat(flushedChunks)).toString()),
);
