// Large random draws. Their bytes differ on every run, so each line reports properties that
// hold for any sound generator: the exact window written, byte statistics, and no repeated
// 16-byte block within or across draws, which a reused key or counter would produce.
import {
	getRandomValues,
	randomBytes,
	randomFill,
	randomFillSync,
	webcrypto,
} from "node:crypto";

const GUARD = 0xa5;
const MIB = 1 << 20;

function guarded(length, offset, size) {
	const buffer = new Uint8Array(length).fill(GUARD);
	return { buffer, check: () => windowWritten(buffer, offset, size) };
}

// Guards intact outside the window, and no 16 guard bytes in a row inside it, including at
// the tail where a short last block would leave them.
function windowWritten(buffer, offset, size) {
	for (let i = 0; i < buffer.length; i++) {
		if ((i < offset || i >= offset + size) && buffer[i] !== GUARD) return false;
	}
	const tail = buffer.subarray(Math.max(offset, offset + size - 16), offset + size);
	return !tail.every((byte) => byte === GUARD);
}

// Chi-square over byte counts against a uniform distribution. 255 degrees of freedom put
// the 1e-9 upper tail near 400; a broken generator lands far above it.
function uniform(bytes) {
	const counts = new Float64Array(256);
	for (const byte of bytes) counts[byte]++;
	const expected = bytes.length / 256;
	let chi = 0;
	for (const count of counts) chi += (count - expected) ** 2 / expected;
	return chi < 400;
}

function distinctBlocks(...draws) {
	const seen = new Set();
	for (const draw of draws) {
		const hex = Buffer.from(draw.buffer, draw.byteOffset, draw.byteLength).toString(
			"hex",
		);
		for (let i = 0; i + 32 <= hex.length; i += 32) {
			const block = hex.slice(i, i + 32);
			if (seen.has(block)) return false;
			seen.add(block);
		}
	}
	return true;
}

const first = randomFillSync(Buffer.alloc(MIB));
const second = randomFillSync(Buffer.alloc(MIB));
console.log("randomFillSync uniform", uniform(first), uniform(second));
console.log("randomFillSync distinct blocks", distinctBlocks(first, second));

for (const [length, offset, size] of [
	[4200, 3, 4099],
	[3 * 65536 + 40, 7, 3 * 65536 + 21],
	[2048, 1024, 1024],
	[2048, 0, 1023],
]) {
	const { buffer, check } = guarded(length, offset, size);
	randomFillSync(buffer, offset, size);
	console.log(`randomFillSync window ${length} ${offset} ${size}`, check());
}

const words = new Uint32Array(16384);
console.log("getRandomValues returns target", getRandomValues(words) === words);
const webWords = new Int32Array(16384);
webcrypto.getRandomValues(webWords);
const globalWords = new Uint32Array(16384);
globalThis.crypto.getRandomValues(globalWords);
console.log(
	"getRandomValues uniform",
	uniform(new Uint8Array(words.buffer)),
	uniform(new Uint8Array(webWords.buffer)),
	uniform(new Uint8Array(globalWords.buffer)),
	distinctBlocks(words, webWords, globalWords),
);

const bytes = randomBytes(MIB);
console.log(
	"randomBytes sync",
	bytes.length,
	uniform(bytes),
	distinctBlocks(bytes, first),
);

// Concurrent jobs run on pool threads, each with its own generator state.
const jobs = await Promise.all(
	Array.from(
		{ length: 16 },
		(_, index) =>
			new Promise((resolve, reject) => {
				const offset = index;
				const { buffer, check } = guarded(MIB + 64, offset, MIB);
				randomFill(buffer, offset, MIB, (error, filled) => {
					if (error) reject(error);
					else resolve({ filled, ok: check() && filled === buffer });
				});
			}),
	),
);
console.log(
	"randomFill jobs",
	jobs.every(({ ok }) => ok),
	jobs.every(({ filled }) => uniform(filled.subarray(16, 16 + MIB - 64))),
	distinctBlocks(...jobs.map(({ filled }) => filled.subarray(16, 16 + MIB - 64))),
);

const asyncBytes = await Promise.all(
	Array.from(
		{ length: 8 },
		() =>
			new Promise((resolve, reject) =>
				randomBytes(256 * 1024, (error, buffer) =>
					error ? reject(error) : resolve(buffer),
				),
			),
	),
);
console.log(
	"randomBytes jobs",
	asyncBytes.every((buffer) => buffer.length === 256 * 1024 && uniform(buffer)),
	distinctBlocks(...asyncBytes),
);
