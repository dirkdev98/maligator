import { Buffer } from "node:buffer";
import { runAsyncRuntimeGapCase } from "./async-case-runner.mjs";
import { runRuntimeGapCase } from "./case-runner.mjs";

const patterns = {
	ascii: ["http/1.1", [104, 116, 116, 112, 47, 49, 46, 49]],
	latin1: ["é£ÿ\u0080", [0xc3, 0xa9, 0xc2, 0xa3, 0xc3, 0xbf, 0xc2, 0x80]],
	mostly: [
		"😀POST /status",
		[0xf0, 0x9f, 0x98, 0x80, 80, 79, 83, 84, 32, 47, 115, 116, 97, 116, 117, 115],
	],
	mixed: [
		"café € 😀\n",
		[99, 97, 102, 0xc3, 0xa9, 32, 0xe2, 0x82, 0xac, 32, 0xf0, 0x9f, 0x98, 0x80, 10],
	],
	cjk: ["東京", [0xe6, 0x9d, 0xb1, 0xe4, 0xba, 0xac]],
	emoji: ["😀🚀", [0xf0, 0x9f, 0x98, 0x80, 0xf0, 0x9f, 0x9a, 0x80]],
	invalid: ["�a����", [0xf0, 0x9f, 0x92, 97, 0xed, 0xa0, 0x80, 0xff]],
	surrogates: ["\ud800a\udc00-", [0xef, 0xbf, 0xbd, 97, 0xef, 0xbf, 0xbd, 45]],
};

function makeInput(content, size) {
	const [pattern, raw] = patterns[content];
	const count = Math.floor(size / raw.length);
	const tail = size % raw.length;
	const text = pattern.repeat(count) + "x".repeat(tail);
	const bytes = new Uint8Array(size);
	const encoded = Uint8Array.from(raw);
	bytes.set(encoded);
	let length = raw.length;
	while (length < count * raw.length) {
		const copy = Math.min(length, count * raw.length - length);
		bytes.set(bytes.subarray(0, copy), length);
		length += copy;
	}
	bytes.fill(120, length);
	return { text, bytes, patternLength: pattern.length, width: raw.length };
}

function stringScore(text) {
	return text.length === 0
		? 0
		: text.length + text.charCodeAt(0) + text.charCodeAt(text.length - 1);
}

function byteScore(bytes, length = bytes.length) {
	return length + bytes[0] + bytes[length - 1];
}

export function makeUtf8Workload(method, content, size) {
	const { text, bytes, patternLength, width } = makeInput(content, size);
	const buffer = Buffer.from(bytes);
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const options = { stream: true };
	const output = Buffer.alloc(size);
	const middlePattern = Math.floor(size / (2 * width));
	const boundary = middlePattern * width;
	// Split after a lead byte when the pattern starts with a multibyte scalar.
	const split = boundary + 1;
	const first = bytes.subarray(0, split);
	const second = bytes.subarray(split);
	const firstUnits =
		middlePattern * patternLength + (second[0] >= 0x80 && second[0] <= 0xbf ? 0 : 1);
	const firstText = text.slice(0, firstUnits);
	const secondText = text.slice(firstUnits);
	const operationsPerScale = Math.max(
		24,
		Math.min(16384, Math.floor((4 * 1024 * 1024) / size)),
	);

	function checkBytes(value, length = value.length) {
		if (length !== bytes.length || !Buffer.from(value).equals(buffer))
			throw new Error("UTF-8 bytes differ");
	}

	function decodeStreaming() {
		const start = decoder.decode(first, options);
		const end = decoder.decode(second);
		return stringScore(start) + stringScore(end);
	}

	async function verifyResponse() {
		if ((await new Response(bytes).text()) !== text)
			throw new Error("Response text differs");
	}

	async function runResponse(scale) {
		const operations = operationsPerScale * scale;
		let checksum = 0;
		for (let i = 0; i < operations; i++) {
			checksum += stringScore(await new Response(bytes).text());
		}
		return { operations, checksum: checksum % 1000000007 };
	}

	if (method === "response") return { verify: verifyResponse, run: runResponse };

	let step;
	function verify() {
		switch (method) {
			case "decode":
				if (decoder.decode(bytes) !== text) throw new Error("Decoded text differs");
				break;
			case "decode-stream":
				if (
					decoder.decode(first, options) !== firstText ||
					decoder.decode(second) !== secondText
				)
					throw new Error("Streaming decoded text differs");
				break;
			case "buffer-to-string":
				if (buffer.toString("utf8") !== text) throw new Error("Buffer text differs");
				break;
			case "buffer-from":
				checkBytes(Buffer.from(text, "utf8"));
				break;
			case "buffer-write":
				checkBytes(output, output.write(text, 0, size, "utf8"));
				break;
			case "encode":
				checkBytes(encoder.encode(text));
				break;
			case "encode-into": {
				const { read, written } = encoder.encodeInto(text, output);
				if (read !== text.length) throw new Error("UTF-8 read count differs");
				checkBytes(output, written);
				break;
			}
		}
	}

	switch (method) {
		case "decode":
			step = () => stringScore(decoder.decode(bytes));
			break;
		case "decode-stream":
			step = decodeStreaming;
			break;
		case "buffer-to-string":
			step = () => stringScore(buffer.toString("utf8"));
			break;
		case "buffer-from":
			step = () => byteScore(Buffer.from(text, "utf8"));
			break;
		case "buffer-write":
			step = () => byteScore(output, output.write(text, 0, size, "utf8"));
			break;
		case "encode":
			step = () => byteScore(encoder.encode(text));
			break;
		case "encode-into":
			step = () => {
				const { read, written } = encoder.encodeInto(text, output);
				return read + byteScore(output, written);
			};
			break;
		default:
			throw new Error("Unknown UTF-8 benchmark method");
	}

	function run(scale) {
		const operations = operationsPerScale * scale;
		let checksum = 0;
		for (let i = 0; i < operations; i++) checksum += step();
		return { operations, checksum: checksum % 1000000007 };
	}

	return { verify, run };
}

export function runUtf8Case(method, content, size) {
	const { verify, run } = makeUtf8Workload(method, content, size);
	verify();
	runRuntimeGapCase(`utf8-${method}-${content}-${size}`, run);
}

export async function runUtf8ResponseCase(content, size) {
	const { verify, run } = makeUtf8Workload("response", content, size);
	await verify();
	await runAsyncRuntimeGapCase(`utf8-response-${content}-${size}`, run);
}
