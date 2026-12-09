import { webcrypto } from "node:crypto";
const subtle = webcrypto.subtle;
const scenario = process.env.WEBCRYPTO_WRAP_CASE;
const hex = (buffer) => Buffer.from(buffer).toString("hex");
const bytes = (text) => Buffer.from(text, "hex");
const material = (length, seed = 1) =>
	Uint8Array.from({ length }, (_, i) => (i * 7 + seed) & 0xff);
const describe = (key) =>
	JSON.stringify([key.type, key.extractable, key.algorithm, key.usages]);
async function show(label, run) {
	try {
		const value = await run();
		console.log(label, value instanceof ArrayBuffer ? hex(value) : value);
	} catch (error) {
		console.log(label, "rejects", error.name);
	}
}
const kek = (length, usages = ["wrapKey", "unwrapKey"]) =>
	subtle.importKey("raw", material(length, 3), "AES-KW", true, usages);
const iv = material(12, 5);

if (scenario === "aes-kw") {
	await show("rfc3394 4.6", async () =>
		subtle.wrapKey(
			"raw",
			await subtle.importKey(
				"raw",
				bytes("00112233445566778899aabbccddeeff000102030405060708090a0b0c0d0e0f"),
				"AES-GCM",
				true,
				["encrypt"],
			),
			await subtle.importKey(
				"raw",
				bytes("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"),
				"AES-KW",
				false,
				["wrapKey"],
			),
			"AES-KW",
		),
	);
	const hmac = { name: "HMAC", hash: "SHA-256" };
	for (const length of [16, 24, 32]) {
		const wrapping = await kek(length);
		console.log(describe(wrapping));
		for (const [label, algorithm, size, usages] of [
			["aes", "AES-GCM", 16, ["encrypt", "decrypt"]],
			["hmac", hmac, 64, ["sign"]],
		]) {
			const key = await subtle.importKey("raw", material(size), algorithm, true, usages);
			const wrapped = await subtle.wrapKey("raw", key, wrapping, "AES-KW");
			console.log(length, label, size, hex(wrapped));
			const back = await subtle.unwrapKey(
				"raw",
				wrapped,
				wrapping,
				{ name: "aes-kw" },
				algorithm,
				true,
				usages,
			);
			console.log(describe(back), hex(await subtle.exportKey("raw", back)));
		}
	}
	const wrapping = await kek(16);
	const wrapped = new Uint8Array(
		await subtle.wrapKey(
			"raw",
			await subtle.importKey("raw", material(16), "AES-CBC", true, ["encrypt"]),
			wrapping,
			"AES-KW",
		),
	);
	await show("unwrapped key encrypts", async () => {
		const key = await subtle.unwrapKey(
			"raw",
			wrapped,
			wrapping,
			"AES-KW",
			"AES-CBC",
			false,
			["encrypt", "decrypt"],
		);
		const cbc = { name: "AES-CBC", iv: material(16, 9) };
		const ciphertext = await subtle.encrypt(cbc, key, Buffer.from("wrapped secret"));
		return `${hex(ciphertext)} ${Buffer.from(await subtle.decrypt(cbc, key, ciphertext))}`;
	});
	wrapped[3] ^= 1;
	await show("tampered", () =>
		subtle.unwrapKey("raw", wrapped, wrapping, "AES-KW", "AES-CBC", true, ["encrypt"]),
	);
	await show("short unwrap input", () =>
		subtle.unwrapKey(
			"raw",
			wrapped.subarray(0, 16),
			wrapping,
			"AES-KW",
			"AES-CBC",
			true,
			["encrypt"],
		),
	);
	await show("20-byte key", async () =>
		subtle.wrapKey(
			"raw",
			await subtle.importKey("raw", material(20), hmac, true, ["sign"]),
			wrapping,
			"AES-KW",
		),
	);
	await show("encrypt", () => subtle.encrypt("AES-KW", wrapping, material(16)));
	await show("generated", async () => {
		const key = await subtle.generateKey({ name: "AES-KW", length: 192 }, true, [
			"wrapKey",
		]);
		const { k, ...jwk } = await subtle.exportKey("jwk", key);
		return `${describe(key)} ${JSON.stringify(jwk)} ${k.length}`;
	});
	const target = await subtle.importKey("raw", material(16), "AES-GCM", true, [
		"encrypt",
	]);
	await show("derived", async () => {
		const hkdf = await subtle.importKey("raw", material(32, 2), "HKDF", false, [
			"deriveKey",
		]);
		const key = await subtle.deriveKey(
			{ name: "HKDF", hash: "SHA-256", salt: material(8), info: material(4) },
			hkdf,
			{ name: "AES-KW", length: 256 },
			false,
			["wrapKey"],
		);
		return `${describe(key)} ${hex(await subtle.wrapKey("raw", target, key, "AES-KW"))}`;
	});
	await show("jwk import", async () => {
		const k = Buffer.from(material(24, 3)).toString("base64url");
		const key = await subtle.importKey(
			"jwk",
			{ kty: "oct", k, alg: "A192KW" },
			"AES-KW",
			false,
			["wrapKey"],
		);
		return `${describe(key)} ${hex(await subtle.wrapKey("raw", target, key, "AES-KW"))}`;
	});
	await show("bad usage", () =>
		subtle.importKey("raw", material(16), "AES-KW", true, ["encrypt"]),
	);
} else if (scenario === "jwk") {
	const key = await subtle.importKey("raw", material(32), "AES-CTR", true, [
		"encrypt",
		"decrypt",
	]);
	const gcm = await subtle.importKey("raw", material(16, 3), "AES-GCM", false, [
		"encrypt",
		"wrapKey",
		"unwrapKey",
	]);
	for (const [label, wrapping, algorithm] of [
		["aes-kw", await kek(32), "AES-KW"],
		["aes-gcm", gcm, { name: "AES-GCM", iv }],
	]) {
		const wrapped = await subtle.wrapKey("jwk", key, wrapping, algorithm);
		console.log(label, wrapped.byteLength, hex(wrapped));
		const back = await subtle.unwrapKey(
			"jwk",
			wrapped,
			wrapping,
			algorithm,
			"AES-CTR",
			true,
			["decrypt"],
		);
		console.log(describe(back), JSON.stringify(await subtle.exportKey("jwk", back)));
	}
	const unwrapBytes = (label, data) =>
		show(label, async () =>
			describe(
				await subtle.unwrapKey(
					"jwk",
					await subtle.encrypt({ name: "AES-GCM", iv }, gcm, data),
					gcm,
					{ name: "AES-GCM", iv },
					"AES-GCM",
					true,
					["encrypt"],
				),
			),
		);
	const json = `{"kty":"oct","k":"${Buffer.from(material(16)).toString("base64url")}"}`;
	await unwrapBytes("byte order mark", Buffer.from(`\ufeff${json}`));
	await unwrapBytes("truncated JSON", Buffer.from(json.slice(0, -1)));
	await unwrapBytes("invalid UTF-8", bytes("7bff7d"));
} else if (scenario === "asymmetric") {
	// RFC 8032 section 7.1, test 1.
	const pkcs8 = bytes(
		"302e020100300506032b657004220420" +
			"9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
	);
	const spki = bytes(
		"302a300506032b6570032100" +
			"d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
	);
	const wrapping = await subtle.importKey("raw", material(32, 3), "AES-GCM", false, [
		"wrapKey",
		"unwrapKey",
	]);
	const gcm = { name: "AES-GCM", iv, additionalData: Buffer.from("ed25519") };
	const roundTrip = async (format, data, usages) => {
		const key = await subtle.importKey(format, data, "Ed25519", true, usages);
		const wrapped = await subtle.wrapKey(format, key, wrapping, gcm);
		console.log(format, hex(wrapped));
		const back = await subtle.unwrapKey(
			format,
			wrapped,
			wrapping,
			gcm,
			"Ed25519",
			false,
			usages,
		);
		console.log(describe(back));
		return back;
	};
	const privateKey = await roundTrip("pkcs8", pkcs8, ["sign"]);
	const publicKey = await roundTrip("spki", spki, ["verify"]);
	const signature = await subtle.sign("Ed25519", privateKey, Buffer.from("message"));
	console.log("signature", hex(signature));
	console.log(
		"verifies",
		await subtle.verify("Ed25519", publicKey, signature, Buffer.from("message")),
	);
} else if (scenario === "errors") {
	const wrapping = await kek(16);
	const target = await subtle.importKey("raw", material(16), "AES-GCM", true, [
		"encrypt",
	]);
	await show("non-extractable", async () =>
		subtle.wrapKey(
			"raw",
			await subtle.importKey("raw", material(16), "AES-GCM", false, ["encrypt"]),
			wrapping,
			"AES-KW",
		),
	);
	await show("without wrapKey usage", async () =>
		subtle.wrapKey("raw", target, await kek(16, ["unwrapKey"]), "AES-KW"),
	);
	await show("without unwrapKey usage", async () =>
		subtle.unwrapKey(
			"raw",
			await subtle.wrapKey("raw", target, wrapping, "AES-KW"),
			await kek(16, ["wrapKey"]),
			"AES-KW",
			"AES-GCM",
			true,
			["encrypt"],
		),
	);
	await show("algorithm mismatch", () =>
		subtle.wrapKey("raw", target, wrapping, { name: "AES-GCM", iv }),
	);
	await show("unknown algorithm", () =>
		subtle.wrapKey("raw", target, wrapping, "AES-XTS"),
	);
	await show("three arguments", () => subtle.wrapKey("raw", target, wrapping));
	await show("unknown format", () => subtle.wrapKey("pem", target, wrapping, "AES-KW"));
	await show("not a key", () => subtle.wrapKey("raw", {}, wrapping, "AES-KW"));
	await show("six arguments", () =>
		subtle.unwrapKey("raw", new Uint8Array(24), wrapping, "AES-KW", "AES-GCM", true),
	);
	await show("usages before algorithm", () =>
		subtle.unwrapKey("raw", new Uint8Array(24), wrapping, "AES-XTS", "AES-GCM", true, [
			"bogus",
		]),
	);
	await show("unwrapped usage", async () =>
		subtle.unwrapKey(
			"raw",
			await subtle.wrapKey("raw", target, wrapping, "AES-KW"),
			wrapping,
			"AES-KW",
			"AES-GCM",
			true,
			["sign"],
		),
	);
	console.log("arity", subtle.wrapKey.length, subtle.unwrapKey.length);
}
