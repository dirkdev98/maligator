// WebCrypto's bulk operations and node:crypto's callback forms copy their input at call time and
// settle from the event loop. Prints the same lines under Node and Maligator; crypto-jobs.test.ts
// compares them.
import { AsyncLocalStorage } from "node:async_hooks";
import * as nodeCrypto from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const subtle = globalThis.crypto.subtle;
// One size runs on the calling thread and one on the blocking pool.
const POOLED = 1 << 20;
const SIZES = [64, POOLED];

const hex = (buffer) => Buffer.from(buffer).toString("hex");
const same = (left, right) => Buffer.from(left).equals(Buffer.from(right));
function input(size, seed) {
	const data = new Uint8Array(size);
	for (let i = 0; i < Math.min(size, 256); i++) data[i] = (i * 31 + seed) & 255;
	for (let filled = 256; filled < size; filled *= 2) data.copyWithin(filled, 0, filled);
	return data;
}
const ofSize = (size) => (size < 1024 ? `${size}B` : `${size >> 10}KiB`);

const hmacKey = await subtle.importKey(
	"raw",
	new Uint8Array(32).fill(11),
	{ name: "HMAC", hash: "SHA-256" },
	false,
	["sign", "verify"],
);
const aesKey = await subtle.importKey(
	"raw",
	new Uint8Array(32).fill(7),
	"AES-GCM",
	false,
	["encrypt", "decrypt"],
);
const iv = new Uint8Array(12).fill(3);
const ed25519 = await subtle.generateKey("Ed25519", false, ["sign", "verify"]);
const ecdsa = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
	"sign",
	"verify",
]);
const ecdsaParams = { name: "ECDSA", hash: "SHA-256" };
const rsa = await subtle.generateKey(
	{
		name: "RSASSA-PKCS1-v1_5",
		modulusLength: 1024,
		publicExponent: new Uint8Array([1, 0, 1]),
		hash: "SHA-256",
	},
	false,
	["sign", "verify"],
);
const ecdh = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
	"deriveBits",
	"deriveKey",
]);
const agreement = { name: "ECDH", public: ecdh.publicKey };

/* Starts `operation` on `data`, overwrites `data` before awaiting, and returns the result. */
async function afterOverwrite(data, operation) {
	const pending = operation(data);
	data.fill(0xff);
	return pending;
}

/* Work on the calling thread ends before the caller can write, so only pooled work needs the copy. */
async function inputCopiedAtCall() {
	const size = POOLED;
	const label = ofSize(size);
	const digest = await afterOverwrite(input(size, 1), (data) =>
		subtle.digest("SHA-256", data),
	);
	const expectedDigest = await subtle.digest("SHA-256", input(size, 1));
	console.log(
		`digest ${label} copied: ${same(digest, expectedDigest)} ${hex(digest).slice(0, 16)}`,
	);

	const tag = await afterOverwrite(input(size, 2), (data) =>
		subtle.sign("HMAC", hmacKey, data),
	);
	console.log(`hmac sign ${label}: ${hex(tag).slice(0, 16)}`);
	const verified = await afterOverwrite(input(size, 2), (data) =>
		subtle.verify("HMAC", hmacKey, tag, data),
	);
	console.log(`hmac verify ${label} copied: ${verified}`);

	const sealed = await afterOverwrite(input(size, 3), (data) =>
		subtle.encrypt({ name: "AES-GCM", iv }, aesKey, data),
	);
	console.log(`aes-gcm encrypt ${label}: ${sealed.byteLength} ${hex(sealed).slice(-32)}`);
	const opened = await afterOverwrite(new Uint8Array(sealed), (data) =>
		subtle.decrypt({ name: "AES-GCM", iv }, aesKey, data),
	);
	console.log(`aes-gcm decrypt ${label} copied: ${same(opened, input(size, 3))}`);

	for (const [name, key, params] of [
		["ed25519", ed25519, "Ed25519"],
		["ecdsa", ecdsa, ecdsaParams],
		["rsassa", rsa, "RSASSA-PKCS1-v1_5"],
	]) {
		const signature = await afterOverwrite(input(size, 4), (data) =>
			subtle.sign(params, key.privateKey, data),
		);
		const signed = await subtle.verify(params, key.publicKey, signature, input(size, 4));
		const checked = await afterOverwrite(input(size, 4), (data) =>
			subtle.verify(params, key.publicKey, signature, data),
		);
		console.log(`${name} ${label} signed copy: ${signed}, verified copy: ${checked}`);
	}
}

/* Rejections from argument checks reach their handlers before any operation's result, inline or pooled. */
async function settleOrder() {
	const events = [];
	const track = (label, promise) =>
		promise.then(
			() => events.push(`${label} fulfilled`),
			(error) => events.push(`${label} rejected ${error.name}`),
		);
	const small = input(64, 5);
	const large = input(1 << 20, 5);
	const tracked = [
		track("digest small", subtle.digest("SHA-256", small)),
		track("digest unknown", subtle.digest("SHA-0", small)),
		track("sign large", subtle.sign("HMAC", hmacKey, large)),
		track("encrypt wrong key", subtle.encrypt({ name: "AES-GCM", iv }, hmacKey, small)),
		track("decrypt bad tag", subtle.decrypt({ name: "AES-GCM", iv }, aesKey, small)),
		track("ed25519 sign small", subtle.sign("Ed25519", ed25519.privateKey, small)),
		track("verify missing signature", subtle.verify("HMAC", hmacKey, undefined, small)),
		track("digest large", subtle.digest("SHA-256", large)),
		track("ecdh bits", subtle.deriveBits(agreement, ecdh.privateKey, 256)),
		track("ecdh bits too long", subtle.deriveBits(agreement, ecdh.privateKey, 512)),
		track("ecdh public as base", subtle.deriveBits(agreement, ecdh.publicKey, 256)),
		track(
			"ecdh key",
			subtle.deriveKey(
				agreement,
				ecdh.privateKey,
				{ name: "AES-GCM", length: 256 },
				false,
				["encrypt"],
			),
		),
	];
	for (let turn = 0; turn < 50; turn++) await null;
	const checked = events.length;
	console.log(`settled within microtasks: ${events.slice().sort().join(", ")}`);
	await Promise.all(tracked);
	console.log(`settled later: ${events.slice(checked).sort().join(", ")}`);
}

const called = (start) =>
	new Promise((resolve) => {
		let synchronous = true;
		start((error, value) => resolve({ error, value, synchronous }));
		synchronous = false;
	});

/* sign, verify, randomBytes, randomFill and checkPrime call back after the caller returns, in its
 * async context, with a copy of the input. */
async function callbacks() {
	const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync("ed25519");
	const storage = new AsyncLocalStorage();
	for (const size of SIZES) {
		const label = ofSize(size);
		const signed = await storage.run(label, () =>
			called((done) => {
				const data = input(size, 8);
				nodeCrypto.sign(null, data, privateKey, (error, value) =>
					done(error, { value, store: storage.getStore() }),
				);
				data.fill(0xff);
			}),
		);
		const valid = nodeCrypto.verify(null, input(size, 8), publicKey, signed.value.value);
		console.log(
			`sign ${label}: async ${!signed.synchronous}, copied ${valid}, store ${signed.value.store}`,
		);
		const verified = await called((done) => {
			const data = input(size, 8);
			nodeCrypto.verify(null, data, publicKey, signed.value.value, done);
			data.fill(0xff);
		});
		console.log(`verify ${label}: ${verified.error} ${verified.value}`);

		const random = await called((done) => nodeCrypto.randomBytes(size, done));
		console.log(
			`randomBytes ${label}: async ${!random.synchronous}, ${random.error} ${random.value.length}`,
		);
		const words = size / 4;
		const target = new Uint32Array(words + 8);
		const filled = await called((done) => nodeCrypto.randomFill(target, 4, words, done));
		const outside = [...target.subarray(0, 4), ...target.subarray(4 + words)].every(
			(word) => word === 0,
		);
		const inside = target.subarray(4, 4 + words).some((word) => word !== 0);
		console.log(
			`randomFill ${label}: async ${!filled.synchronous}, same target ${filled.value === target}, outside untouched ${outside}, filled ${inside}`,
		);
	}
	// 2^127 - 1 is prime, and wide enough that testing it runs on the pool.
	const mersenne = Buffer.from((2n ** 127n - 1n).toString(16), "hex");
	const prime = await called((done) => {
		const candidate = new Uint8Array(mersenne);
		nodeCrypto.checkPrime(candidate, done);
		candidate.fill(0);
	});
	console.log(
		`checkPrime 127 bits: async ${!prime.synchronous}, ${prime.error} ${prime.value}`,
	);
	for (const [name, call] of [
		["sign", () => nodeCrypto.sign(null, input(64, 9), privateKey, "not a function")],
		[
			"verify",
			() => nodeCrypto.verify(null, input(64, 9), publicKey, new Uint8Array(64), 1),
		],
	]) {
		try {
			call();
		} catch (error) {
			console.log(`${name} with a bad callback: ${error.code}`);
		}
	}
}

/* A job keeps the key it started with after the program drops every reference to the key's
 * object and the collector reclaims it. */
async function keyOutlivesItsObject() {
	setFlagsFromString("--expose-gc");
	const collect = runInNewContext("gc");
	const message = input(64, 12);
	const ecdh = { name: "ECDH", namedCurve: "P-256" };
	const own = await subtle.generateKey(ecdh, true, ["deriveBits"]);
	const peer = await subtle.generateKey(ecdh, true, ["deriveBits"]);
	const expected = await subtle.deriveBits(
		{ name: "ECDH", public: own.publicKey },
		peer.privateKey,
		256,
	);
	const nodePair = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
	const nodePublic = nodePair.publicKey;
	const pending = await (async () => {
		const signing = await subtle.generateKey(
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["sign", "verify"],
		);
		const jobs = [];
		for (let i = 0; i < 16; i++) {
			jobs.push({
				kind: "subtle",
				signature: subtle.sign(ecdsaParams, signing.privateKey, message),
			});
			jobs.push({
				kind: "node",
				signature: new Promise((resolve, reject) =>
					nodeCrypto.sign("sha256", message, nodePair.privateKey, (error, value) =>
						error ? reject(error) : resolve(value),
					),
				),
			});
			jobs.push({
				kind: "ecdh",
				bits: subtle.deriveBits(
					{ name: "ECDH", public: peer.publicKey },
					own.privateKey,
					256,
				),
			});
		}
		return { jobs, verifyKey: signing.publicKey };
	})();
	delete nodePair.privateKey;
	delete own.privateKey;
	delete peer.publicKey;
	collect();
	collect();
	let signatures = 0;
	let secrets = 0;
	for (const job of pending.jobs) {
		if (job.kind === "subtle") {
			if (
				await subtle.verify(ecdsaParams, pending.verifyKey, await job.signature, message)
			)
				signatures++;
		} else if (job.kind === "node") {
			if (nodeCrypto.verify("sha256", message, nodePublic, await job.signature))
				signatures++;
		} else if (same(await job.bits, expected)) secrets++;
	}
	console.log(`valid signatures ${signatures}, matching secrets ${secrets}`);
}

const selected = process.env.MAL_TEST_CRYPTO_JOBS_CASE;
for (const [name, run] of Object.entries({
	inputCopiedAtCall,
	settleOrder,
	callbacks,
	keyOutlivesItsObject,
})) {
	if (selected === undefined || selected === name) await run();
}
