import { webcrypto } from "node:crypto";
const subtle = webcrypto.subtle;
const scenario = process.env.WEBCRYPTO_ECDH_CASE;
const hex = (buffer) => Buffer.from(buffer).toString("hex");
const b64 = (text) => Buffer.from(text, "base64url");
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

// Fixed fictional key pairs, generated once with Node.
const PAIRS = {
	"P-256": [
		{
			x: "_tb3f2bd6XsXNS6Y4U1WRtCUbJhPHMoKojwACM7ubWE",
			y: "a7cRqRVfYXUVlYVD5fiwxl3tSmom2kpWB_M8-uLgb7I",
			d: "aKX7EyFs8k3W1N0Rh1qSDx1ZTBvjNxo0I5W4TGIdLmk",
		},
		{
			x: "ZWBfQV399fCqj23CbZ8z8TIwF0dufaGLPLE3spkmDrw",
			y: "FmFjuALZwdis-ctmeEef8mQVjjBCQK3N2EdihjI8aIQ",
			d: "tORqFdmq-FL5ZD-0XIIX59G4niCkx7bKtBMqrhZb3Tg",
		},
	],
	"P-384": [
		{
			x: "xjjOWxmCQQ-zwLbyxli0qjj7dNkTnez8tCu0_ln9QHImBgdS-uwV9yhSIgSrXf-s",
			y: "RguUk3BYZL5wj7DXau5unAfnA_BCt9--3jAaliwOOmFa8ADbkPWzzjUp1w86I2FT",
			d: "Jih1LNiiVYv4JaBbDQY1gcDDsgDIIRjh23NuybSVTu3MUCjcK8sR2BmDFueWqdTA",
		},
		{
			x: "yOLgfhR9SlquF5RkzvEGeUcbhHkQjiZzjIQ7seP7SA6aSUyu_eEIoa_ELwiUP6JC",
			y: "gfpcv0LxGq9M4GQNdBaIYYGPWxr_5NRs7icyyCYRvD4fQnf4JeAJz7h_Akeic8JP",
			d: "FywFaKPsyhIqaFP0EuPeAuahuMSFV9qiAs42u9htzGcA4Qft1F6QvKqcZDhkT5uB",
		},
	],
	"P-521": [
		{
			x: "AW5xGuiURPkg0OM3DXHV8pfDGwOxxefsW3NsNsvyHP5Io0hxCHN2DpZQW2X5YZlCjT9arCLsXH2Y41pyGS5pwhXG",
			y: "AfGiLNSaimDLbmdk2RAmfM7ic2t8DfPmjMde7kwUj_hNRjBoqLJ5Q8g5a8NDOsqDNslU8Z3OGdSNseooY_1Hlypq",
			d: "AFq7OaRAZzsVWsrmp8t7gHjQN71y0XSdtZWmPEjebAj-d64pCS_zYCqrqkcc5LQz8vwp4OCc0cxCPoEX-Fx369KC",
		},
		{
			x: "AckoSLtiIN3g2mdfGPtehMpst90ELcjTiNSxKJTQU3l8XSjZwEBYbLne2fY2LjVdx2Gl9oBCKNjI0lYD2no8x3nU",
			y: "AdYEIZ7PhljaWEbbKUQ-eTjrZ5hGZ2-4sqy3WaPi5m3vLhB9yVKX8p3E_S8HevwZsuxnJyYgr2QgdSjZPP6hSHe5",
			d: "AR6zMyvzFxwMg6a666KTC_pxko_G7kKMDLAW-MjKJep9ktess5-EsUAXc8zcqpTDb8Q2OyN96w7Tm8xKi_V9bdwI",
		},
	],
};
// RFC 7748 section 6.1.
const X25519_PAIRS = [
	{
		d: "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
		x: "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a",
	},
	{
		d: "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb",
		x: "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f",
	},
];
const ECDSA_P521 = {
	x: "AW6hGcqAzOKvdRlOnjL2lorivGCKEndIPuNPxkZYkYMGyz8EyPHYk8EZnGKzhFj2cd_WfHIO3zz9fga-nrZ2HU4a",
	y: "AbdprjClgyHKOI4c0KPCyl1pLGcebijrNvlvpUN6tTRb3w9OmQNUQd369Kx6lv_SHopVJOiMVvdFAJQeyp6u9GmN",
	d: "ADgaMGNzmoCaAGCd2YoO9LKu6E_xtvPCYdMmqWBBRsiDyzAyKl9LLrLChwXyxdEqA7A_L_m9dYh7m4osgJv9nTY8",
};
const MESSAGE = new TextEncoder().encode("maligator elliptic curves");
// Node-made P1363 signatures of MESSAGE.
const NODE_SIGNATURES = {
	"P-521 SHA-512":
		"00d20c07b98b3db1f34cf1d5e81e84150cf02c1f367364711e05f7209e196eba65b74e295ce94356963c86d906db797ca46ef92c5d9195f4bff87c72f5b8e4eb519a0138d03e39ccf94e3578243218cd73a14709cd4379c2cb63b9bafacb7b9a9ee84b41fc7154f00df52c1d8730acd448a8871ebb621f5e63a7713cd8a01b0508e0c38f",
	"P-521 SHA-256":
		"003928dfe35681d14a338db6fafe6ed76ea3bea466aed9325666d73eb70a4867d2ba91cbce646b0dd4a1479b89d3ed6303c4975af9478ba54c297cbeae9ceb82b63e011a35309d1a66895498f93cac8988119e3535f51981d5fd2a29bfe25e676f4b38f0bf654cd75d90b964d0c493a99fbd5782917db564c9bf458d01857da171499815",
	"P-256 SHA-512":
		"4928afcb35811ce93c6f8841a5160c1b155d5f28cd08154a2348bb2d694ba939ea58a2172bd87ac576359a70e0dcdbf0a0cbf259fb6cf9e00791ceccd716164e",
};

const ecdh = (namedCurve) => ({ name: "ECDH", namedCurve });
const importEcdh = (curve, pair, usages = ["deriveBits", "deriveKey"]) =>
	subtle.importKey("jwk", { kty: "EC", crv: curve, ...pair }, ecdh(curve), true, usages);
const importEcdhPublic = (curve, { x, y }) =>
	subtle.importKey("jwk", { kty: "EC", crv: curve, x, y }, ecdh(curve), true, []);
const x25519Private = ({ d }) =>
	subtle.importKey(
		"pkcs8",
		Buffer.concat([
			Buffer.from("302e020100300506032b656e04220420", "hex"),
			Buffer.from(d, "hex"),
		]),
		"X25519",
		true,
		["deriveBits", "deriveKey"],
	);
const x25519Public = ({ x }) =>
	subtle.importKey("raw", Buffer.from(x, "hex"), "X25519", true, []);

if (scenario === "agree") {
	for (const curve of Object.keys(PAIRS)) {
		const [a, b] = PAIRS[curve];
		const privateA = await importEcdh(curve, a);
		const privateB = await importEcdh(curve, b);
		const publicA = await importEcdhPublic(curve, a);
		const publicB = await importEcdhPublic(curve, b);
		console.log(curve, describe(privateA), describe(publicB));
		await show(`${curve} a*B`, () =>
			subtle.deriveBits({ name: "ECDH", public: publicB }, privateA, null),
		);
		await show(`${curve} b*A`, () =>
			subtle.deriveBits({ name: "ECDH", public: publicA }, privateB),
		);
		for (const length of [0, 7, 256, 384, 528])
			await show(`${curve} ${length} bits`, () =>
				subtle.deriveBits({ name: "ECDH", public: publicB }, privateA, length),
			);
	}
	const [alice, bob] = X25519_PAIRS;
	const privateAlice = await x25519Private(alice);
	const publicBob = await x25519Public(bob);
	console.log("X25519", describe(privateAlice), describe(publicBob));
	await show("X25519 rfc 7748", () =>
		subtle.deriveBits({ name: "X25519", public: publicBob }, privateAlice, null),
	);
	await show("X25519 reverse", async () =>
		subtle.deriveBits(
			{ name: "X25519", public: await x25519Public(alice) },
			await x25519Private(bob),
			256,
		),
	);
	const smallOrder = await subtle.importKey(
		"raw",
		new Uint8Array(32),
		"X25519",
		true,
		[],
	);
	await show("X25519 small order", () =>
		subtle.deriveBits({ name: "X25519", public: smallOrder }, privateAlice, 256),
	);
	for (const [label, type] of [
		["AES-GCM 128", { name: "AES-GCM", length: 128 }],
		["HMAC default", { name: "HMAC", hash: "SHA-256" }],
		["HMAC 256", { name: "HMAC", hash: "SHA-256", length: 256 }],
		["HKDF", "HKDF"],
	])
		await show(`deriveKey ${label}`, async () => {
			const usages =
				label === "HKDF"
					? ["deriveBits"]
					: label.startsWith("HMAC")
						? ["sign"]
						: ["encrypt"];
			const key = await subtle.deriveKey(
				{ name: "X25519", public: publicBob },
				privateAlice,
				type,
				label !== "HKDF",
				usages,
			);
			return label === "HKDF" ? describe(key) : hex(await subtle.exportKey("raw", key));
		});
}

if (scenario === "formats") {
	for (const curve of Object.keys(PAIRS)) {
		const key = await importEcdh(curve, PAIRS[curve][0]);
		const publicKey = await importEcdhPublic(curve, PAIRS[curve][0]);
		await show(`${curve} pkcs8`, () => subtle.exportKey("pkcs8", key));
		await show(`${curve} spki`, () => subtle.exportKey("spki", publicKey));
		await show(`${curve} raw`, () => subtle.exportKey("raw", publicKey));
		await show(`${curve} jwk`, async () =>
			JSON.stringify(await subtle.exportKey("jwk", key)),
		);
		await show(`${curve} public jwk`, async () =>
			JSON.stringify(await subtle.exportKey("jwk", publicKey)),
		);
		await show(`${curve} pkcs8 round trip`, async () =>
			describe(
				await subtle.importKey(
					"pkcs8",
					await subtle.exportKey("pkcs8", key),
					ecdh(curve),
					false,
					["deriveKey"],
				),
			),
		);
		await show(`${curve} spki round trip`, async () =>
			hex(
				await subtle.exportKey(
					"raw",
					await subtle.importKey(
						"spki",
						await subtle.exportKey("spki", publicKey),
						ecdh(curve),
						true,
						[],
					),
				),
			),
		);
		const raw = new Uint8Array(await subtle.exportKey("raw", publicKey));
		const size = (raw.length - 1) / 2;
		const compressed = new Uint8Array(1 + size);
		compressed[0] = 2 | (raw[raw.length - 1] & 1);
		compressed.set(raw.subarray(1, 1 + size), 1);
		await show(`${curve} compressed`, async () =>
			subtle.exportKey(
				"raw",
				await subtle.importKey("raw", compressed, ecdh(curve), true, []),
			),
		);
	}
	const alice = await x25519Private(X25519_PAIRS[0]);
	const bob = await x25519Public(X25519_PAIRS[1]);
	await show("X25519 pkcs8", () => subtle.exportKey("pkcs8", alice));
	await show("X25519 spki", () => subtle.exportKey("spki", bob));
	await show("X25519 raw", () => subtle.exportKey("raw", bob));
	await show("X25519 jwk", async () =>
		JSON.stringify(await subtle.exportKey("jwk", alice)),
	);
	await show("X25519 public jwk", async () =>
		JSON.stringify(await subtle.exportKey("jwk", bob)),
	);
	await show("X25519 jwk round trip", async () =>
		describe(
			await subtle.importKey(
				"jwk",
				await subtle.exportKey("jwk", alice),
				"X25519",
				true,
				["deriveBits"],
			),
		),
	);
}

if (scenario === "errors") {
	const [a, b] = PAIRS["P-256"];
	const privateA = await importEcdh("P-256", a);
	const publicB = await importEcdhPublic("P-256", b);
	const bitsOnly = await importEcdh("P-256", a, ["deriveBits"]);
	const p384 = await importEcdhPublic("P-384", PAIRS["P-384"][1]);
	const alice = await x25519Private(X25519_PAIRS[0]);
	const bob = await x25519Public(X25519_PAIRS[1]);
	const signing = await subtle.importKey(
		"jwk",
		{ kty: "EC", crv: "P-256", x: b.x, y: b.y },
		{ name: "ECDSA", namedCurve: "P-256" },
		true,
		["verify"],
	);
	const bits = (algorithm, key) => () => subtle.deriveBits(algorithm, key, 128);
	await show("generate sign usage", () =>
		subtle.generateKey(ecdh("P-256"), true, ["sign"]),
	);
	await show("generate no usages", () => subtle.generateKey(ecdh("P-256"), true, []));
	await show("generate secp256k1", () =>
		subtle.generateKey(ecdh("secp256k1"), true, ["deriveBits"]),
	);
	await show("import private no usages", () => importEcdh("P-256", a, []));
	await show("import private sign usage", () => importEcdh("P-256", a, ["sign"]));
	await show("import public derive usage", () =>
		subtle.importKey(
			"jwk",
			{ kty: "EC", crv: "P-256", x: b.x, y: b.y },
			ecdh("P-256"),
			true,
			["deriveBits"],
		),
	);
	await show("import curve mismatch", () =>
		subtle.importKey("jwk", { kty: "EC", crv: "P-256", ...a }, ecdh("P-384"), true, [
			"deriveBits",
		]),
	);
	await show("import off-curve point", () =>
		subtle.importKey(
			"jwk",
			{ kty: "EC", crv: "P-256", x: b.x, y: a.y },
			ecdh("P-256"),
			true,
			[],
		),
	);
	await show("import X25519 as ECDH", () =>
		subtle.importKey(
			"raw",
			Buffer.from(X25519_PAIRS[1].x, "hex"),
			ecdh("P-256"),
			true,
			[],
		),
	);
	await show("curve mismatch", bits({ name: "ECDH", public: p384 }, privateA));
	await show("public is private", bits({ name: "ECDH", public: privateA }, privateA));
	await show("base is public", bits({ name: "ECDH", public: publicB }, publicB));
	await show("X25519 public for ECDH", bits({ name: "ECDH", public: bob }, privateA));
	await show("ECDSA public for ECDH", bits({ name: "ECDH", public: signing }, privateA));
	await show("ECDH name with X25519 keys", bits({ name: "ECDH", public: bob }, alice));
	await show("public not a key", bits({ name: "ECDH", public: {} }, privateA));
	await show("missing deriveKey usage", () =>
		subtle.deriveKey(
			{ name: "ECDH", public: publicB },
			bitsOnly,
			{ name: "AES-GCM", length: 128 },
			true,
			["encrypt"],
		),
	);
	await show("deriveKey too long", () =>
		subtle.deriveKey(
			{ name: "ECDH", public: publicB },
			privateA,
			{ name: "HMAC", hash: "SHA-512" },
			true,
			["sign"],
		),
	);
}

if (scenario === "generate") {
	for (const algorithm of [
		ecdh("P-256"),
		ecdh("P-384"),
		ecdh("P-521"),
		{ name: "X25519" },
	]) {
		const label = algorithm.namedCurve ?? algorithm.name;
		const one = await subtle.generateKey(algorithm, true, [
			"deriveBits",
			"deriveKey",
			"deriveBits",
		]);
		const two = await subtle.generateKey(algorithm, false, ["deriveBits"]);
		console.log(
			label,
			describe(one.publicKey),
			describe(one.privateKey),
			describe(two.privateKey),
		);
		const ab = hex(
			await subtle.deriveBits(
				{ ...algorithm, public: two.publicKey },
				one.privateKey,
				null,
			),
		);
		const ba = hex(
			await subtle.deriveBits(
				{ ...algorithm, public: one.publicKey },
				two.privateKey,
				null,
			),
		);
		console.log(label, "agree", ab === ba, ab.length / 2);
		const pkcs8 = await subtle.exportKey("pkcs8", one.privateKey);
		const again = await subtle.importKey("pkcs8", pkcs8, algorithm, true, ["deriveBits"]);
		console.log(
			label,
			"pkcs8 round trip",
			hex(pkcs8) === hex(await subtle.exportKey("pkcs8", again)),
		);
		const jwk = await subtle.exportKey("jwk", one.privateKey);
		const fromJwk = await subtle.importKey("jwk", jwk, algorithm, true, ["deriveBits"]);
		console.log(
			label,
			"jwk round trip",
			hex(pkcs8) === hex(await subtle.exportKey("pkcs8", fromJwk)),
		);
	}
	const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-521" }, true, [
		"sign",
		"verify",
	]);
	console.log("ECDSA P-521", describe(pair.publicKey), describe(pair.privateKey));
	for (const hash of ["SHA-256", "SHA-384", "SHA-512"]) {
		const signature = await subtle.sign(
			{ name: "ECDSA", hash },
			pair.privateKey,
			MESSAGE,
		);
		console.log(
			hash,
			signature.byteLength,
			await subtle.verify({ name: "ECDSA", hash }, pair.publicKey, signature, MESSAGE),
		);
	}
}

if (scenario === "web-push") {
	// RFC 8291 appendix A: the aes128gcm message body a push service receives.
	const asPublic = b64(
		"BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
	);
	const uaPublic = b64(
		"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
	);
	const auth = b64("BTBZMqHH6r4Tts7J_aSIgg");
	const salt = b64("DGv6ra1nlYgDCS1FRnbzlw");
	const sender = await subtle.importKey(
		"jwk",
		{
			kty: "EC",
			crv: "P-256",
			x: asPublic.subarray(1, 33).toString("base64url"),
			y: asPublic.subarray(33).toString("base64url"),
			d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
		},
		ecdh("P-256"),
		false,
		["deriveBits"],
	);
	const receiver = await subtle.importKey("raw", uaPublic, ecdh("P-256"), false, []);
	const secret = await subtle.deriveBits({ name: "ECDH", public: receiver }, sender, 256);
	const hkdf = async (ikm, salt, info, bits) =>
		subtle.deriveBits(
			{ name: "HKDF", hash: "SHA-256", salt, info },
			await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]),
			bits,
		);
	const ikm = await hkdf(
		secret,
		auth,
		Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]),
		256,
	);
	const cek = await hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 128);
	const nonce = await hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 96);
	const key = await subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
	const record = Buffer.concat([
		Buffer.from("When I grow up, I want to be a watermelon"),
		Buffer.from([2]),
	]);
	const ciphertext = await subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, record);
	const header = Buffer.alloc(21);
	salt.copy(header);
	header.writeUInt32BE(4096, 16);
	header[20] = asPublic.length;
	console.log(
		Buffer.concat([header, asPublic, Buffer.from(ciphertext)]).toString("base64url"),
	);
}

const importEcdsa = (curve, pair, usages) =>
	subtle.importKey(
		"jwk",
		{ kty: "EC", crv: curve, ...pair },
		{ name: "ECDSA", namedCurve: curve },
		true,
		usages,
	);
const ECDSA_KEYS = { "P-521": ECDSA_P521, "P-256": PAIRS["P-256"][0] };

if (scenario === "ecdsa") {
	for (const [label, signature] of Object.entries(NODE_SIGNATURES)) {
		const [curve, hash] = label.split(" ");
		const { x, y } = ECDSA_KEYS[curve];
		const key = await importEcdsa(curve, { x, y }, ["verify"]);
		const bytes = Buffer.from(signature, "hex");
		await show(`${label} node signature`, () =>
			subtle.verify({ name: "ECDSA", hash }, key, bytes, MESSAGE),
		);
		bytes[bytes.length - 1] ^= 1;
		await show(`${label} tampered`, () =>
			subtle.verify({ name: "ECDSA", hash }, key, bytes, MESSAGE),
		);
		await show(`${label} wrong hash`, () =>
			subtle.verify(
				{ name: "ECDSA", hash: hash === "SHA-256" ? "SHA-384" : "SHA-256" },
				key,
				Buffer.from(signature, "hex"),
				MESSAGE,
			),
		);
	}
	const key = await importEcdsa("P-521", ECDSA_P521, ["sign"]);
	console.log("P-521", describe(key));
	await show("P-521 raw public", async () =>
		subtle.exportKey(
			"raw",
			await importEcdsa("P-521", { x: ECDSA_P521.x, y: ECDSA_P521.y }, ["verify"]),
		),
	);
	await show("P-521 pkcs8", () => subtle.exportKey("pkcs8", key));
}

// Maligator signatures, which the test verifies with Node.
if (scenario === "signatures") {
	for (const label of Object.keys(NODE_SIGNATURES)) {
		const [curve, hash] = label.split(" ");
		const key = await importEcdsa(curve, ECDSA_KEYS[curve], ["sign"]);
		console.log(label, hex(await subtle.sign({ name: "ECDSA", hash }, key, MESSAGE)));
	}
}
