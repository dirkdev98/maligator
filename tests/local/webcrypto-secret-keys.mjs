import { createSecretKey, webcrypto } from "node:crypto";
import { inspect } from "node:util";
const subtle = webcrypto.subtle;
const scenario = process.env.WEBCRYPTO_SECRET_CASE;
const hex = (buffer) => Buffer.from(buffer).toString("hex");
const bytes = (text) => Buffer.from(text, "hex");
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

if (scenario === "ctr") {
	const key = await subtle.importKey(
		"raw",
		bytes("2b7e151628aed2a6abf7158809cf4f3c"),
		"AES-CTR",
		false,
		["encrypt", "decrypt"],
	);
	const plaintext = bytes(
		"6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411",
	);
	const ctr = (counter, length) => ({ name: "AES-CTR", counter: bytes(counter), length });
	const base = "f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff";
	await show("sp800-38a", () => subtle.encrypt(ctr(base, 128), key, plaintext));
	await show("short counter", () => subtle.encrypt(ctr(base, 64), key, plaintext));
	await show("round trip", async () =>
		hex(
			await subtle.decrypt(
				ctr(base, 64),
				key,
				await subtle.encrypt(ctr(base, 64), key, plaintext),
			),
		),
	);
	for (const [counter, length] of [
		["000102030405060708090a0bfffffffe", 32],
		["0001020304050607ffffffffffffffff", 64],
		["00010203040506ffffffffffffffffff", 72],
		["ffffffffffffffffffffffffffffffff", 128],
	])
		await show(`wrap ${length}`, () =>
			subtle.encrypt(ctr(counter, length), key, plaintext),
		);
	await show("counter space", () =>
		subtle.encrypt(ctr("00000000000000000000000000000000", 1), key, plaintext),
	);
	await show("zero length", () => subtle.encrypt(ctr(base, 0), key, plaintext));
	await show("long length", () => subtle.encrypt(ctr(base, 129), key, plaintext));
	await show("short block", () =>
		subtle.encrypt({ ...ctr(base, 64), counter: bytes("f0f1") }, key, plaintext),
	);
	await show("missing length", () =>
		subtle.encrypt({ name: "AES-CTR", counter: bytes(base) }, key, plaintext),
	);
} else if (scenario === "jwk") {
	const material = (length) => Uint8Array.from({ length }, (_, i) => i * 7 + 1);
	for (const name of ["AES-GCM", "AES-CBC", "AES-CTR"])
		for (const length of [16, 24, 32]) {
			const key = await subtle.importKey("raw", material(length), name, true, [
				"encrypt",
				"decrypt",
			]);
			const jwk = await subtle.exportKey("jwk", key);
			console.log(name, length, JSON.stringify(jwk));
			const back = await subtle.importKey("jwk", jwk, name, true, ["decrypt"]);
			console.log(describe(back), hex(await subtle.exportKey("raw", back)));
		}
	for (const hash of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
		const key = await subtle.importKey(
			"raw",
			material(20),
			{ name: "HMAC", hash },
			true,
			["sign"],
		);
		const jwk = await subtle.exportKey("jwk", key);
		console.log(hash, JSON.stringify(jwk));
		const back = await subtle.importKey("jwk", jwk, { name: "HMAC", hash }, true, [
			"sign",
		]);
		console.log(describe(back), hex(await subtle.sign("HMAC", back, material(3))));
	}
	const valid = { kty: "oct", k: Buffer.from(material(16)).toString("base64url") };
	const attempt = (label, jwk, extractable = true, usages = ["encrypt"]) =>
		show(label, async () =>
			describe(await subtle.importKey("jwk", jwk, "AES-GCM", extractable, usages)),
		);
	await attempt("plain", valid);
	await attempt("matching metadata", {
		...valid,
		alg: "A128GCM",
		use: "enc",
		key_ops: ["encrypt", "decrypt"],
		ext: true,
	});
	await attempt("wrong kty", { ...valid, kty: "RSA" });
	await attempt("missing k", { kty: "oct" });
	await attempt("wrong alg", { ...valid, alg: "A256GCM" });
	await attempt("wrong use", { ...valid, use: "sig" });
	await attempt("ext mismatch", { ...valid, ext: false });
	await attempt("ext without extractable", { ...valid, ext: false }, false);
	await attempt("missing op", { ...valid, key_ops: ["decrypt"] });
	await attempt("bad length", { ...valid, k: "AAAA" });
	await show("raw HMAC length", () =>
		subtle
			.importKey(
				"raw",
				material(16),
				{ name: "HMAC", hash: "SHA-256", length: 200 },
				true,
				["sign"],
			)
			.then(describe),
	);
	await show("non-extractable export", async () =>
		subtle.exportKey(
			"jwk",
			await subtle.importKey("raw", material(16), "AES-GCM", false, ["encrypt"]),
		),
	);
} else if (scenario === "generate") {
	const generate = (label, algorithm, usages, extractable = true) =>
		show(label, async () => {
			const key = await subtle.generateKey(algorithm, extractable, usages);
			const raw = extractable ? (await subtle.exportKey("raw", key)).byteLength : "-";
			return `${describe(key)} ${raw}`;
		});
	await generate("aes-gcm", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]);
	await generate("aes-cbc", { name: "aes-cbc", length: 128 }, ["decrypt"], false);
	await generate("aes-ctr", { name: "AES-CTR", length: 192 }, ["encrypt"]);
	await generate("hmac", { name: "HMAC", hash: "SHA-256" }, ["sign", "verify"]);
	await generate("hmac-512", { name: "HMAC", hash: { name: "SHA-512" } }, ["verify"]);
	await generate("hmac length", { name: "HMAC", hash: "SHA-1", length: 128 }, ["sign"]);
	await generate("aes length", { name: "AES-GCM", length: 100 }, ["encrypt"]);
	await generate("aes no length", { name: "AES-GCM" }, ["encrypt"]);
	await generate("pbkdf2", { name: "PBKDF2" }, ["deriveBits"]);
	await generate("no usages", { name: "AES-GCM", length: 128 }, []);
	await generate("bad usage", { name: "AES-GCM", length: 128 }, ["sign"]);
	const key = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, [
		"encrypt",
		"decrypt",
	]);
	const iv = new Uint8Array(12);
	await show("generated round trip", async () =>
		hex(
			await subtle.decrypt(
				{ name: "AES-GCM", iv },
				key,
				await subtle.encrypt({ name: "AES-GCM", iv }, key, bytes("c0ffee")),
			),
		),
	);
} else if (scenario === "hkdf") {
	const importIkm = (ikm, usages = ["deriveBits"]) =>
		subtle.importKey("raw", bytes(ikm), "HKDF", false, usages);
	const rfc = await importIkm("0b".repeat(22));
	const parameters = {
		name: "HKDF",
		hash: "SHA-256",
		salt: bytes("000102030405060708090a0b0c"),
		info: bytes("f0f1f2f3f4f5f6f7f8f9"),
	};
	console.log(describe(rfc));
	await show("rfc5869 case 1", () => subtle.deriveBits(parameters, rfc, 336));
	await show("rfc5869 case 3", async () =>
		subtle.deriveBits(
			{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new Uint8Array(0) },
			await importIkm("0b".repeat(22)),
			336,
		),
	);
	for (const hash of ["SHA-1", "SHA-384", "SHA-512"])
		await show(hash, () => subtle.deriveBits({ ...parameters, hash }, rfc, 256));
	await show("zero bits", () => subtle.deriveBits(parameters, rfc, 0));
	await show("null length", () => subtle.deriveBits(parameters, rfc, null));
	await show("partial byte", () => subtle.deriveBits(parameters, rfc, 7));
	await show("too long", () => subtle.deriveBits(parameters, rfc, 255 * 32 * 8 + 8));
	await show(
		"longest",
		async () => (await subtle.deriveBits(parameters, rfc, 255 * 32 * 8)).byteLength,
	);
	await show("missing info", () =>
		subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0) }, rfc, 8),
	);
	await show("extractable import", () =>
		subtle.importKey("raw", bytes("00"), "HKDF", true, ["deriveBits"]),
	);
	await show("export", () => subtle.exportKey("raw", rfc));
	await show("wrong usage", async () =>
		subtle.deriveBits(parameters, await importIkm("0b", ["deriveKey"]), 8),
	);
	await show("wrong algorithm", async () =>
		subtle.deriveBits(
			{ name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(0), iterations: 1 },
			rfc,
			8,
		),
	);
	const order = [];
	const observed = new Proxy(parameters, {
		get(target, property, receiver) {
			if (typeof property === "string") order.push(property);
			return Reflect.get(target, property, receiver);
		},
	});
	await subtle.deriveBits(observed, rfc, 8);
	console.log("member order", order.join(","));
} else if (scenario === "derive-key") {
	const password = await subtle.importKey(
		"raw",
		Buffer.from("password"),
		"PBKDF2",
		false,
		["deriveKey"],
	);
	const pbkdf2 = {
		name: "PBKDF2",
		hash: "SHA-256",
		salt: Buffer.from("salt"),
		iterations: 1000,
	};
	const aes = await subtle.deriveKey(
		pbkdf2,
		password,
		{ name: "AES-GCM", length: 256 },
		true,
		["encrypt", "decrypt"],
	);
	console.log(describe(aes), hex(await subtle.exportKey("raw", aes)));
	const iv = new Uint8Array(12);
	console.log(
		hex(await subtle.encrypt({ name: "AES-GCM", iv }, aes, Buffer.from("secret"))),
	);
	const ikm = await subtle.importKey("raw", bytes("0b".repeat(22)), "HKDF", false, [
		"deriveKey",
		"deriveBits",
	]);
	const hkdf = { name: "HKDF", hash: "SHA-384", salt: bytes("00"), info: bytes("01") };
	const hmac = await subtle.deriveKey(
		hkdf,
		ikm,
		{ name: "HMAC", hash: "SHA-256" },
		true,
		["sign"],
	);
	console.log(describe(hmac), JSON.stringify(await subtle.exportKey("jwk", hmac)));
	const short = await subtle.deriveKey(
		hkdf,
		ikm,
		{ name: "HMAC", hash: "SHA-1", length: 128 },
		false,
		["verify"],
	);
	console.log(describe(short));
	const derive = (label, base, algorithm, derived, usages = ["encrypt"]) =>
		show(label, async () =>
			describe(await subtle.deriveKey(algorithm, base, derived, false, usages)),
		);
	const bitsOnly = await subtle.importKey("raw", Buffer.from("pw"), "PBKDF2", false, [
		"deriveBits",
	]);
	await derive("needs deriveKey usage", bitsOnly, pbkdf2, {
		name: "AES-CBC",
		length: 128,
	});
	await derive("bad aes length", password, pbkdf2, { name: "AES-CBC", length: 100 });
	await derive("missing aes length", password, pbkdf2, { name: "AES-CTR" });
	await derive("unsupported target", password, pbkdf2, { name: "HKDF" });
	await derive("no usages", password, pbkdf2, { name: "AES-GCM", length: 128 }, []);
	await derive("bad usage", password, pbkdf2, { name: "AES-GCM", length: 128 }, ["sign"]);
	console.log(typeof subtle.deriveKey, subtle.deriveKey.length);
}
if (scenario === "hidden") {
	const material = bytes("8f9ea1b2c3d4e5f60718293a4b5c6d7e");
	const cryptoKey = await subtle.importKey(
		"raw",
		material,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const reveals = (value) => {
		const text = inspect(value, { showHidden: true, depth: Infinity, getters: true });
		return text.includes("8f 9e a1") || text.includes("ArrayBuffer");
	};
	for (const key of [createSecretKey(material), cryptoKey]) {
		console.log(key.constructor.name);
		console.log("inspect", reveals(key), "nested", reveals({ list: [key] }));
		console.log("symbols", Object.getOwnPropertySymbols(key));
		console.log("spread", reveals({ ...key }), "assign", reveals(Object.assign({}, key)));
		console.log(
			"descriptors",
			Reflect.ownKeys(Object.getOwnPropertyDescriptors(key)).some(
				(name) => typeof name === "symbol",
			),
		);
	}
}
