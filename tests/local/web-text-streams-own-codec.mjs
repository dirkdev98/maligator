// TextEncoderStream and TextDecoderStream run their own codec. With
// MAL_PATCH_TEXT_CODECS=1 this replaces the TextEncoder and TextDecoder prototype
// members first; the streams' output must not change and the patches must never run.
// Node's streams call the patched members, so the native test compares a patched run
// with Node's unpatched one.
const calls = [];
const installed = [];

function patch(prototype, name) {
	const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
	const replacement = (...args) => {
		calls.push(`${prototype.constructor.name}.${name}`);
		return "value" in descriptor ? undefined : "patched";
	};
	try {
		Object.defineProperty(
			prototype,
			name,
			"value" in descriptor ? { value: replacement } : { get: replacement },
		);
		const updated = Object.getOwnPropertyDescriptor(prototype, name);
		if (("value" in descriptor ? updated.value : updated.get) === replacement) {
			installed.push(`${prototype.constructor.name}.${name}`);
		}
	} catch {
		calls.push(`cannot patch ${name}`);
	}
}

if (process.env.MAL_PATCH_TEXT_CODECS === "1") {
	for (const name of ["encode", "encodeInto"]) patch(TextEncoder.prototype, name);
	for (const name of ["decode", "encoding", "fatal", "ignoreBOM"]) {
		patch(TextDecoder.prototype, name);
	}
}

async function drain(stream, format) {
	const out = [];
	const reader = stream.readable.getReader();
	const writer = stream.writable.getWriter();
	return { writer, done: collect() };

	async function collect() {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return out;
				out.push(format(value));
			}
		} catch (error) {
			out.push(`error ${error.name}`);
			return out;
		}
	}
}

async function encodes(chunks) {
	const stream = new TextEncoderStream();
	const { writer, done } = await drain(stream, (bytes) => [...bytes].join(","));
	for (const chunk of chunks) writer.write(chunk);
	writer.close().catch(() => {});
	return done;
}

async function decodes(label, options, chunks) {
	const stream = new TextDecoderStream(label, options);
	const { writer, done } = await drain(stream, JSON.stringify);
	for (const chunk of chunks) writer.write(new Uint8Array(chunk)).catch(() => {});
	writer.close().catch(() => {});
	return done;
}

const encoder = new TextEncoderStream();
const decoder = new TextDecoderStream("UTF-16LE", { fatal: true, ignoreBOM: true });
console.log("encoder encoding", encoder.encoding);
console.log("decoder options", decoder.encoding, decoder.fatal, decoder.ignoreBOM);

console.log("ascii and accents", await encodes(["plain", "café", 42]));
console.log("pair split across chunks", await encodes(["a\ud83d", "\ude00b"]));
console.log("lone high surrogate at close", await encodes(["end\ud83d"]));
console.log("lone low surrogate", await encodes(["\ude00x"]));

console.log(
	"split utf-8 sequence",
	await decodes(undefined, undefined, [
		[0xe2, 0x82],
		[0xac, 0x21],
	]),
);
console.log(
	"byte order mark",
	await decodes("utf-8", undefined, [[0xef, 0xbb, 0xbf, 0x68, 0x69]]),
);
console.log(
	"kept byte order mark",
	await decodes("utf-8", { ignoreBOM: true }, [[0xef, 0xbb, 0xbf, 0x68]]),
);
console.log(
	"utf-16le halves",
	await decodes("utf-16le", undefined, [[0x68, 0x00, 0x69], [0x00]]),
);
console.log(
	"truncated at close",
	await decodes("utf-8", undefined, [[0x61, 0xe2, 0x82]]),
);
console.log(
	"fatal invalid byte",
	await decodes("utf-8", { fatal: true }, [[0x61], [0xff]]),
);
console.log("patched members ran", calls);
if (process.env.MAL_PATCH_TEXT_CODECS === "1")
	console.log("installed", JSON.stringify(installed));
