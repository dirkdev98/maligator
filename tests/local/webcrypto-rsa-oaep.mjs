import { webcrypto } from "node:crypto";
const subtle = webcrypto.subtle;
const scenario = process.env.WEBCRYPTO_RSA_OAEP_CASE;
const hex = (buffer) => Buffer.from(buffer).toString("hex");
const describe = (key) =>
	JSON.stringify([
		key.type,
		key.extractable,
		{
			...key.algorithm,
			publicExponent: key.algorithm.publicExponent && hex(key.algorithm.publicExponent),
		},
		key.usages,
	]);
async function show(label, run) {
	try {
		const value = await run();
		console.log(label, value instanceof ArrayBuffer ? hex(value) : value);
	} catch (error) {
		console.log(label, "rejects", error.name, error.code);
	}
}

// A fixed fictional 2048-bit key, generated once with Node.
const PEM_2048 = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDINqkRm8RBd7aJ
i7bPTPjFYAdaL9dgww3T59t1xGeR7uPVD71dcPlubaQC4eO7FtbGzR+Jw6y9kAOZ
hmyhQmwU8QDqvwn1jKKih9WgNCo0iMca03fbRpTpfbuee4o9uO4f9PhQNoCAq49m
P0g6t2NLEtSZJ/7E5AHYlnqUSjlti9ukJyIfFdtgPH+kVuPFaR67mSL1GizgpCfO
H7c9Ioh+yTaxjCGW2VgDtVTOKpu91TXgGMakn7gSqhK5acIdC74uViLaXkS221LY
aimUz/dP33y/hf6D3ICexnZT8T0sL1T8vt6Myg8/YnfScXOFDV6QFJS4MeFY23Hf
blNCDikrAgMBAAECggEAA0psCUyN82TZfLWYVHGXmH2QEV+TmCph5KI9HViUOotP
y6rduhaccEAKv+YLkqx47OfmhU1QiQXAHBAKuAnPR0wrb4WipG+3z+5l8034MEiG
kT55jAKYeaVQkKByMLqEkMTmJ0IGEayq3ODcZI6qv0tOGuhT4SjoONxG+Sn70KeX
iMP2FsTGaK41/h7DVVfbPPzMN+P/pp552o3AG6VHh0qW31+S3GLAT+iiQoI8UqVL
kxCOuIZyaJLa2Ht8orKGLk64G1sK01IXjEpBDmTumHI+nF3DTsQyc+YCV279yPw9
HUg9ckHQuOb6PvNKGLjnMP7E/4FyVK3ZzAjU4NXXWQKBgQDwdTIO1sV+7B/2vkCZ
gTjOPAmWNuM0lzXzSxzy0PfRO3FYdfFZ/DpBBRNGqyTE0k/HGYwmMSdJH27JmgeC
Kw/ssyyv4IZGZwAYBP9R63Hx54P8q2C65entIo/CogJkNU+WZWe7ItGjPyJSx7Sb
V7BOi2+TD6UHeb6xOhXAVSjYQwKBgQDVJ40iKSxQOX/qOKcnvaC1YfalQastDyJH
cDX7+wcQpW3ue1ma5NL4u/FGY4x5gg0VpYXTQEtBCYJTYXQgIlln//Vr/J7fSkp8
cryOEgUZUiJyvk0H6uipP4AfIZgMqTuJeBVAhy4ZNCvoiO1Q5+1X0NgGn5yJMg1j
tVFiuEfw+QKBgQCXLdfPJJD+/44JIAyVdn00jOKqItAunHM7B5qnv2JPlkPpDh40
KTSm9H3uDGQNqvylfRZ0XKsKeky5S7I00MYuV2hdG5jQYqnYcCvmYVU+dgSxsz4Z
w7uTcAtan2lJf4sOT6ssKPQM4wC9cvnGQReECn6Xw1pKnOybmJ1cUy5e6QKBgHa7
s1gmCzMc9G3p5OK0NIMU8KkZLVrKJVQZ41hbepIBNH01ZLJtaD95oWqOJT/B+7vl
GeiU1daCj4AWtvL3b0oJQBJJA85puZgc6X9R9lkmcV3tN0eDyNoOLzYoJmRXGHz4
0Q3CvyD2+MZtD5STvJfAE7WMz0t1ABRceds9v4UxAoGAXRey5WhoiW0eaE4MzVO/
3ciqW9mPFeVfUK6uyro3NyK+JDfVYS6C8h9ldOAgiHWpnMipBANWJpne7q/RX+UF
KE+v1iHepMTw86A6CBGX/mJg+VSzaIfSQZmRbywlrjm3yR0MwklUOnKeoD0EMz30
NEnGUtebfjtfglQJa6uJ8WY=
-----END PRIVATE KEY-----
`;
const PKCS8 = Buffer.from(PEM_2048.replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
const MESSAGE = Buffer.from("maligator rsa");
const HASHES = ["SHA-1", "SHA-256", "SHA-384", "SHA-512"];
const oaep = (hash) => ({ name: "RSA-OAEP", hash });
const privateKey = (hash = "SHA-256", usages = ["decrypt", "unwrapKey"]) =>
	subtle.importKey("pkcs8", PKCS8, oaep(hash), true, usages);
async function publicKey(hash = "SHA-256", usages = ["encrypt", "wrapKey"]) {
	const jwk = await subtle.exportKey("jwk", await privateKey(hash));
	return subtle.importKey(
		"jwk",
		{ kty: "RSA", n: jwk.n, e: jwk.e },
		oaep(hash),
		true,
		usages,
	);
}

if (scenario === "keys") {
	for (const hash of HASHES) {
		const key = await privateKey(hash);
		console.log(hash, "private", describe(key));
		const jwk = await subtle.exportKey("jwk", key);
		console.log(hash, "jwk", jwk.alg, JSON.stringify(jwk.key_ops), jwk.ext, jwk.kty);
		const pub = await publicKey(hash);
		console.log(hash, "public", describe(pub));
		const publicJwk = await subtle.exportKey("jwk", pub);
		console.log(
			hash,
			"public jwk",
			publicJwk.alg,
			JSON.stringify(publicJwk.key_ops),
			publicJwk.e,
		);
		await show(`${hash} jwk round trip`, async () =>
			describe(await subtle.importKey("jwk", jwk, oaep(hash), true, ["decrypt"])),
		);
	}
	const key = await privateKey();
	await show(
		"pkcs8 export",
		async () => hex(await subtle.exportKey("pkcs8", key)) === hex(PKCS8),
	);
	const pub = await publicKey();
	const spki = await subtle.exportKey("spki", pub);
	await show("spki", () => spki);
	await show("spki import", async () =>
		describe(await subtle.importKey("spki", spki, oaep("SHA-384"), false, ["encrypt"])),
	);
	await show("spki empty usages", async () =>
		describe(await subtle.importKey("spki", spki, oaep("SHA-1"), true, [])),
	);
	await show("as RSA-PSS key", async () =>
		describe(
			await subtle.importKey("pkcs8", PKCS8, { name: "RSA-PSS", hash: "SHA-256" }, true, [
				"sign",
			]),
		),
	);
}

if (scenario === "roundtrip") {
	for (const hash of HASHES) {
		const pub = await publicKey(hash);
		const key = await privateKey(hash);
		for (const label of [undefined, new Uint8Array(0), Buffer.from("label")]) {
			const algorithm =
				label === undefined ? { name: "RSA-OAEP" } : { name: "RSA-OAEP", label };
			await show(
				`${hash} label ${label === undefined ? "none" : hex(label)}`,
				async () => {
					const ciphertext = await subtle.encrypt(algorithm, pub, MESSAGE);
					return `${ciphertext.byteLength} ${Buffer.from(await subtle.decrypt(algorithm, key, ciphertext))}`;
				},
			);
		}
	}
	await show(
		"longest message",
		async () =>
			(await subtle.encrypt("RSA-OAEP", await publicKey(), new Uint8Array(190)))
				.byteLength,
	);
	await show("empty message", async () => {
		const ciphertext = await subtle.encrypt(
			"RSA-OAEP",
			await publicKey(),
			new Uint8Array(0),
		);
		return (await subtle.decrypt("RSA-OAEP", await privateKey(), ciphertext)).byteLength;
	});
}

// Ciphertexts and a wrapped AES key Node made with the fixed key.
if (scenario === "node-ciphertexts") {
	await show("SHA-256 label", async () =>
		Buffer.from(
			await subtle.decrypt(
				{ name: "RSA-OAEP", label: Buffer.from("web") },
				await privateKey(),
				Buffer.from(
					"59cdb1edf45b49cc49b18e50f16875b4951caee50e570014915636ac5d9509eb53a824ab11d675ff3ad5090dd3c20a927a0f1f0d59d9111c7240be96467e03957b54f259c8e250437699b091fa21f5f9de9c22fa4a2da01b0bece0eca5ff95c666836d8b361104b802e3e52c54dac793b1f05696e206e98f301c9e5db95335b8013640161765204d62ab47b6a8a287a55cc11b6d95f22aa1112767f9e148d86b13e1c55e750b7d095c8e27562c6f488ef73518498aeb28e1ce477b14a121c321d98f6974815c8aa3613b1dbd328658b651a3065b2c12ba1ed235eb3c67740e11b188fa3f8c5be457659b26c0d61ae64ac47885bcbdb00a232ec90d8d6a46a60a",
					"hex",
				),
			),
		).toString(),
	);
	await show("SHA-1", async () =>
		Buffer.from(
			await subtle.decrypt(
				{ name: "RSA-OAEP" },
				await privateKey("SHA-1"),
				Buffer.from(
					"5f0ead944bc027d8c55dae2d3ca8043a52d57f3c14d5d375dde882986bf2349a8fb06ceca66733c384d85e21bed0e5a479dfec458fbfb5b7b324c7edcb3ea1ae460a94dbf2480345468ce068191bdb333e40a451bb02ce9e089a79e642ca1e99c69218967752689d65078bf1a09532e035c460cf41715b2fcb1a9fea08a8454f651c6dec38ee6aeff68038c95359b68c690c6bbcff8ebd9d688b2d203fe83bfa927ae4d060d795ce0b64582f00a681756317956008beedeef5d74e53ac72c8fca73d0530b5ca02711dcb2e4f0d7501c248bda371a0e8bb05fec3adb74e77c145fcf9dc0b99ec7a6f442397615df52e0cbbe779a4854b0c8ffde125f73bd5b754",
					"hex",
				),
			),
		).toString(),
	);
	await show("unwrap AES key", async () => {
		const key = await subtle.unwrapKey(
			"raw",
			Buffer.from(
				"016b3bf8f9bf942d5c838a3ae88bc3e68fe955f05be87bf0216303d97cc999b802488da230d14547eb28ee3c61397c20e860fde6d6c79cc94832b74c85d9a27e134cf3514a6b13d06532ab676e78baa6d823637b87d28edb07461e02753ab0a395f5cd8c90edec889dc6b0991d82d781da51ad415ec58624ed2780337a1f1e2a145d6db976b286da809f916c452760a0170a1340320f342f3882f6f4888c3ea4fd9adaedfde0c354f0a818bfc2206974682565381b4611622cce6505c0f71e19e5b3beaeb0f8dd1be2664272e95d9d56a05d13beb77eb7668209768ea03922d3b85a84e97a2718cb1da76cf1a6f5ce1ce374f299fcba37d2827e0b5001aa536d",
				"hex",
			),
			await privateKey(),
			{ name: "RSA-OAEP" },
			"AES-GCM",
			true,
			["encrypt"],
		);
		return `${describe(key)} ${hex(await subtle.exportKey("raw", key))}`;
	});
}

if (scenario === "generate") {
	for (const usages of [
		["encrypt", "decrypt", "wrapKey", "unwrapKey"],
		["decrypt"],
		["unwrapKey", "wrapKey"],
	]) {
		await show(`generate ${usages}`, async () => {
			const pair = await subtle.generateKey(
				{
					name: "RSA-OAEP",
					modulusLength: 1024,
					publicExponent: new Uint8Array([1, 0, 1]),
					hash: "SHA-1",
				},
				false,
				usages,
			);
			return `${describe(pair.publicKey)} ${describe(pair.privateKey)}`;
		});
	}
	await show("generated keys round-trip", async () => {
		const pair = await subtle.generateKey(
			{
				name: "RSA-OAEP",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-512",
			},
			true,
			["encrypt", "decrypt"],
		);
		const ciphertext = await subtle.encrypt("RSA-OAEP", pair.publicKey, MESSAGE);
		return Buffer.from(
			await subtle.decrypt("RSA-OAEP", pair.privateKey, ciphertext),
		).toString();
	});
	for (const modulusLength of [511, 512, 1001]) {
		await show(`generate ${modulusLength} bits`, async () => {
			const pair = await subtle.generateKey(
				{
					name: "RSA-OAEP",
					modulusLength,
					publicExponent: new Uint8Array([1, 0, 1]),
					hash: "SHA-1",
				},
				false,
				["encrypt", "decrypt"],
			);
			const ciphertext = await subtle.encrypt("RSA-OAEP", pair.publicKey, MESSAGE);
			const plaintext = await subtle.decrypt("RSA-OAEP", pair.privateKey, ciphertext);
			return `${pair.publicKey.algorithm.modulusLength} ${Buffer.from(plaintext)}`;
		});
	}
}

if (scenario === "wrap") {
	const pub = await publicKey();
	const key = await privateKey();
	const aes = await subtle.importKey("raw", Buffer.alloc(32, 7), "AES-GCM", true, [
		"encrypt",
		"decrypt",
	]);
	const hmac = await subtle.importKey(
		"raw",
		Buffer.alloc(32, 9),
		{ name: "HMAC", hash: "SHA-256" },
		true,
		["sign"],
	);
	for (const [name, wrapped, algorithm, usages] of [
		["AES-GCM", aes, "AES-GCM", ["decrypt"]],
		["HMAC", hmac, { name: "HMAC", hash: "SHA-256" }, ["sign"]],
	]) {
		for (const format of ["raw", "jwk"]) {
			await show(`${name} ${format}`, async () => {
				const bytes = await subtle.wrapKey(format, wrapped, pub, { name: "RSA-OAEP" });
				const unwrapped = await subtle.unwrapKey(
					format,
					bytes,
					key,
					{ name: "RSA-OAEP" },
					algorithm,
					true,
					usages,
				);
				return `${bytes.byteLength} ${describe(unwrapped)} ${hex(await subtle.exportKey("raw", unwrapped))}`;
			});
		}
	}
	await show("wrap with labels", async () => {
		const bytes = await subtle.wrapKey("raw", aes, pub, {
			name: "RSA-OAEP",
			label: Buffer.from("x"),
		});
		return subtle.unwrapKey(
			"raw",
			bytes,
			key,
			{ name: "RSA-OAEP", label: Buffer.from("y") },
			"AES-GCM",
			true,
			["encrypt"],
		);
	});
	await show("wrap with an encrypt-only key", async () =>
		subtle.wrapKey("raw", aes, await publicKey("SHA-256", ["encrypt"]), {
			name: "RSA-OAEP",
		}),
	);
	await show("unwrap with a decrypt-only key", async () =>
		subtle.unwrapKey(
			"raw",
			new Uint8Array(256),
			await privateKey("SHA-256", ["decrypt"]),
			{ name: "RSA-OAEP" },
			"AES-GCM",
			true,
			["encrypt"],
		),
	);
	await show("wrap with the private key", () =>
		subtle.wrapKey("raw", aes, key, { name: "RSA-OAEP" }),
	);
	await show("JWK too large for a 1024-bit key", async () => {
		const pair = await subtle.generateKey(
			{
				name: "RSA-OAEP",
				modulusLength: 1024,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["wrapKey", "unwrapKey"],
		);
		return subtle.wrapKey("jwk", aes, pair.publicKey, { name: "RSA-OAEP" });
	});
}

if (scenario === "errors") {
	const pub = await publicKey();
	const key = await privateKey();
	const generate = (hash, usages) =>
		subtle.generateKey(
			{
				name: "RSA-OAEP",
				modulusLength: 1024,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash,
			},
			true,
			usages,
		);
	const jwk = await subtle.exportKey("jwk", pub);
	const cases = {
		"encrypt with the private key": () => subtle.encrypt("RSA-OAEP", key, MESSAGE),
		"decrypt with the public key": () =>
			subtle.decrypt("RSA-OAEP", pub, new Uint8Array(256)),
		"message too long": () => subtle.encrypt("RSA-OAEP", pub, new Uint8Array(191)),
		"garbage ciphertext": () => subtle.decrypt("RSA-OAEP", key, new Uint8Array(256)),
		"short ciphertext": () => subtle.decrypt("RSA-OAEP", key, new Uint8Array(5)),
		"label mismatch": async () =>
			subtle.decrypt(
				"RSA-OAEP",
				key,
				await subtle.encrypt({ name: "RSA-OAEP", label: Buffer.from("a") }, pub, MESSAGE),
			),
		"string label": () => subtle.encrypt({ name: "RSA-OAEP", label: "x" }, pub, MESSAGE),
		"RSA-OAEP with an AES key": async () =>
			subtle.encrypt(
				"RSA-OAEP",
				await subtle.importKey("raw", new Uint8Array(16), "AES-GCM", false, ["encrypt"]),
				MESSAGE,
			),
		"AES-GCM with an RSA-OAEP key": () =>
			subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, pub, MESSAGE),
		"RSA-OAEP with an RSA-PSS key": async () =>
			subtle.encrypt(
				"RSA-OAEP",
				await subtle.importKey(
					"pkcs8",
					PKCS8,
					{ name: "RSA-PSS", hash: "SHA-256" },
					false,
					["sign"],
				),
				MESSAGE,
			),
		"generate with sign": () => generate("SHA-256", ["sign"]),
		"generate with encrypt only": () => generate("SHA-256", ["encrypt"]),
		"generate without usages": () => generate("SHA-256", []),
		"generate with an unknown hash": () => generate("SHA-3", ["decrypt"]),
		"import spki for decrypt": async () =>
			subtle.importKey(
				"spki",
				await subtle.exportKey("spki", pub),
				oaep("SHA-256"),
				true,
				["decrypt"],
			),
		"import pkcs8 for encrypt": () =>
			subtle.importKey("pkcs8", PKCS8, oaep("SHA-256"), true, ["encrypt"]),
		"import pkcs8 without usages": () =>
			subtle.importKey("pkcs8", PKCS8, oaep("SHA-256"), true, []),
		"import raw": async () =>
			subtle.importKey(
				"raw",
				await subtle.exportKey("spki", pub),
				oaep("SHA-256"),
				true,
				["encrypt"],
			),
		"import jwk with another alg": () =>
			subtle.importKey("jwk", jwk, oaep("SHA-1"), true, ["encrypt"]),
		"import jwk with RS256": () =>
			subtle.importKey("jwk", { ...jwk, alg: "RS256" }, oaep("SHA-256"), true, [
				"encrypt",
			]),
		"import jwk with use sig": () =>
			subtle.importKey("jwk", { ...jwk, use: "sig" }, oaep("SHA-256"), true, ["encrypt"]),
		"import jwk with other key_ops": () =>
			subtle.importKey("jwk", { ...jwk, key_ops: ["verify"] }, oaep("SHA-256"), true, [
				"encrypt",
			]),
		"import jwk ext false": () =>
			subtle.importKey("jwk", { ...jwk, ext: false }, oaep("SHA-256"), true, ["encrypt"]),
		"import an EC key": async () => {
			const ec = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
				"sign",
			]);
			return subtle.importKey(
				"spki",
				await subtle.exportKey("spki", ec.publicKey),
				oaep("SHA-256"),
				true,
				["encrypt"],
			);
		},
	};
	for (const [label, run] of Object.entries(cases)) await show(label, run);
}

// Randomized ciphertexts, which the test decrypts with Node.
if (scenario === "encrypted") {
	for (const hash of HASHES) {
		console.log(
			hash,
			hex(
				await subtle.encrypt(
					{ name: "RSA-OAEP", label: Buffer.from(hash) },
					await publicKey(hash),
					MESSAGE,
				),
			),
		);
	}
}

// Node decrypts the "encrypted" lines Maligator printed.
if (scenario === "decrypt") {
	for (const line of process.env.WEBCRYPTO_RSA_OAEP_CIPHERTEXTS.trim().split("\n")) {
		const [hash, ciphertext] = line.split(" ");
		await show(hash, async () =>
			Buffer.from(
				await subtle.decrypt(
					{ name: "RSA-OAEP", label: Buffer.from(hash) },
					await privateKey(hash),
					Buffer.from(ciphertext, "hex"),
				),
			).toString(),
		);
	}
}
