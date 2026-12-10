// Digests, HMACs and stream ciphers over multi-kilobyte inputs fed in uneven pieces, so
// block buffers, keystream offsets and the bulk paths' chunk boundaries carry state across
// update() calls, plus AES-CTR's counter wrapping past 2^128. Long outputs print as their
// SHA-256 to keep the comparison readable.
import crypto from "node:crypto";

const bytes = (length, seed) => {
	const out = Buffer.alloc(length);
	let state = seed;
	for (let i = 0; i < length; i++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		out[i] = state & 0xff;
	}
	return out;
};
const PIECES = [
	1, 3, 17, 55, 64, 65, 255, 256, 257, 1023, 1024, 1025, 4093, 16384, 20011,
];
const data = bytes(PIECES.reduce((sum, size) => sum + size, 0) + 777, 0x2545f491);
const fingerprint = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

const feed = (update, input, pieces) => {
	let at = 0;
	for (const size of pieces) {
		update(input.subarray(at, at + size));
		at += size;
	}
	update(input.subarray(at));
};

const digests = ["md5", "sha1", "sha256", "sha512", "md5-sha1"];
const half = 1 + 3 + 17 + 55 + 64 + 65 + 255;
for (const name of digests) {
	const whole = crypto.createHash(name).update(data).digest("hex");
	const hash = crypto.createHash(name);
	feed((piece) => hash.update(piece), data.subarray(0, half), PIECES.slice(0, 6));
	const copy = hash.copy();
	feed((piece) => hash.update(piece), data.subarray(half), PIECES.slice(6));
	copy.update(data.subarray(half, half + 1000));
	console.log("digest", name, whole, hash.digest("hex"), copy.digest("hex"));
	const hmac = crypto.createHmac(name, data.subarray(5, 205));
	feed((piece) => hmac.update(piece), data, PIECES);
	console.log("digest hmac", name, hmac.digest("hex"));
}

const aad = data.subarray(100, 129);
const ciphers = [
	["aes-128-gcm", 16, 12],
	["aes-256-gcm", 32, 60],
	["chacha20-poly1305", 32, 12],
	["aes-256-ctr", 32, 16],
];
for (const [name, keyLength, ivLength] of ciphers) {
	const key = data.subarray(1000, 1000 + keyLength);
	const iv = data.subarray(2000, 2000 + ivLength);
	const aead = !name.endsWith("-ctr");
	const options = aead ? { authTagLength: 16 } : undefined;
	const cipher = crypto.createCipheriv(name, key, iv, options);
	if (aead) cipher.setAAD(aad);
	const parts = [];
	feed((piece) => parts.push(cipher.update(piece)), data, PIECES);
	parts.push(cipher.final());
	const sealed = Buffer.concat(parts);
	const tag = aead ? cipher.getAuthTag().toString("hex") : "";
	const decipher = crypto.createDecipheriv(name, key, iv, options);
	if (aead) {
		decipher.setAAD(aad);
		decipher.setAuthTag(Buffer.from(tag, "hex"));
	}
	const opened = [];
	feed((piece) => opened.push(decipher.update(piece)), sealed, [...PIECES].reverse());
	opened.push(decipher.final());
	console.log(
		"cipher",
		name,
		ivLength,
		sealed.length,
		fingerprint(sealed),
		tag,
		Buffer.concat(opened).equals(data),
	);
}
const wrapping = crypto.createCipheriv(
	"aes-128-ctr",
	data.subarray(0, 16),
	Buffer.alloc(16, 0xff),
);
console.log(
	"ctr wrap",
	fingerprint(Buffer.concat([wrapping.update(data.subarray(0, 4099)), wrapping.final()])),
);
