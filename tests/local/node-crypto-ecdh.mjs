import crypto from "node:crypto";
const scenario = process.env.NODE_CRYPTO_ECDH_CASE;
const b64 = (text) => Buffer.from(text, "base64url");
function show(label, run) {
	try {
		const value = run();
		console.log(label, Buffer.isBuffer(value) ? value.toString("hex") : value);
	} catch (error) {
		console.log(label, "throws", error.name, error.code);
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
	secp256k1: [
		{
			x: "Q8xwOcaPR48YvFCPxhhJujMR5B6rSfB59F0HrAuLPng",
			y: "W2PtsHia1VGqEJqFr3FHhj8KJ47GAmu6tKKIoqZz9Po",
			d: "xl9g-7OLoKhmfuVthH7HcgBUQep84pIgBq2Awb7rM6o",
		},
		{
			x: "eEQ5oZ8DcPYexoZOjdPOBQdYOXzuClw-au1oggCMJTw",
			y: "lSIbrKT40eBUcXiim227lxkUm6m1THIFa07XcIJRSfg",
			d: "m_zjg_qE7tpuvYI42vlEcGKe0KdXCxJWUnHye5s_mSI",
		},
	],
};
const NODE_CURVES = {
	"P-256": "prime256v1",
	"P-521": "secp521r1",
	secp256k1: "secp256k1",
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
const MESSAGE = Buffer.from("maligator elliptic curves");
// Node-made signatures of MESSAGE by the first secp256k1 key; the DER one has a high s.
const NODE_SIGNATURES = [
	[
		"sha256",
		"der",
		"304502207633fec9a2febf631353bf8eac2ad211f84f89bf20d830229e0183b94c01831c022100e90e654e2c1e34da27f168cc7306586fed6f5af5b4bcd022ae054c9652fd1d2a",
	],
	[
		"sha512",
		"ieee-p1363",
		"04b3052072f7f6822a4692fe0f8eef0655ccd66fd4c8b35e21c1fa4aba1d40df540568a80a743b7146a17986ae497c3153ff2a9ddee3903857f26eef18517421",
	],
];

const ecPrivate = (curve, pair) =>
	crypto.createPrivateKey({ key: { kty: "EC", crv: curve, ...pair }, format: "jwk" });
const ecPublic = (curve, { x, y }) =>
	crypto.createPublicKey({ key: { kty: "EC", crv: curve, x, y }, format: "jwk" });
const x25519Private = ({ d }) =>
	crypto.createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b656e04220420", "hex"),
			Buffer.from(d, "hex"),
		]),
		format: "der",
		type: "pkcs8",
	});
const x25519Public = ({ x }) =>
	crypto.createPublicKey({
		key: { kty: "OKP", crv: "X25519", x: Buffer.from(x, "hex").toString("base64url") },
		format: "jwk",
	});
const describeKey = (key) =>
	JSON.stringify([key.type, key.asymmetricKeyType, key.asymmetricKeyDetails]);

if (scenario === "keys") {
	const supported = new Set(["prime256v1", "secp256k1", "secp384r1", "secp521r1"]);
	console.log(
		crypto
			.getCurves()
			.filter((curve) => supported.has(curve))
			.join(","),
	);
	for (const namedCurve of ["secp521r1", "P-521", "secp256k1", "secp256r1"])
		show(`generate ${namedCurve}`, () => {
			const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve });
			return `${describeKey(publicKey)} ${describeKey(privateKey)}`;
		});
	show("generate x25519", () => {
		const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
		const der = privateKey.export({ format: "der", type: "pkcs8" });
		const again = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
		return `${describeKey(publicKey)} ${describeKey(privateKey)} ${again.equals(privateKey)}`;
	});
	show("generate x25519 jwk encoding", () => {
		const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519", {
			publicKeyEncoding: { format: "jwk" },
			privateKeyEncoding: { format: "jwk" },
		});
		return `${Object.keys(publicKey)} ${Object.keys(privateKey)} ${publicKey.x === privateKey.x}`;
	});
	for (const curve of ["P-521", "secp256k1"]) {
		const key = ecPrivate(curve, PAIRS[curve][0]);
		show(`${curve} private`, () => describeKey(key));
		show(`${curve} pkcs8`, () => key.export({ format: "der", type: "pkcs8" }));
		show(`${curve} sec1`, () => key.export({ format: "der", type: "sec1" }));
		show(`${curve} spki`, () =>
			crypto.createPublicKey(key).export({ format: "der", type: "spki" }),
		);
		show(`${curve} jwk`, () => JSON.stringify(key.export({ format: "jwk" })));
		show(`${curve} pem round trip`, () =>
			crypto.createPrivateKey(key.export({ format: "pem", type: "pkcs8" })).equals(key),
		);
		show(`${curve} sec1 round trip`, () =>
			crypto
				.createPrivateKey({
					key: key.export({ format: "der", type: "sec1" }),
					format: "der",
					type: "sec1",
				})
				.equals(key),
		);
	}
	const alice = x25519Private(X25519_PAIRS[0]);
	show("x25519 private", () => describeKey(alice));
	show("x25519 public from private", () =>
		crypto.createPublicKey(alice).export({ format: "der", type: "spki" }),
	);
	show("x25519 jwk", () => JSON.stringify(alice.export({ format: "jwk" })));
	show("x25519 pem", () => alice.export({ format: "pem", type: "pkcs8" }));
	show("x25519 jwk round trip", () =>
		crypto
			.createPrivateKey({ key: alice.export({ format: "jwk" }), format: "jwk" })
			.equals(alice),
	);
	show("x25519 sign", () => crypto.sign(null, MESSAGE, alice));
}

if (scenario === "diffie-hellman") {
	for (const curve of Object.keys(PAIRS)) {
		const [a, b] = PAIRS[curve];
		show(`${curve} a*B`, () =>
			crypto.diffieHellman({
				privateKey: ecPrivate(curve, a),
				publicKey: ecPublic(curve, b),
			}),
		);
		show(`${curve} b*A`, () =>
			crypto.diffieHellman({
				privateKey: ecPrivate(curve, b),
				publicKey: ecPrivate(curve, a),
			}),
		);
	}
	const alice = x25519Private(X25519_PAIRS[0]);
	const bob = x25519Public(X25519_PAIRS[1]);
	show("x25519 rfc 7748", () =>
		crypto.diffieHellman({ privateKey: alice, publicKey: bob }),
	);
	const ed = crypto.generateKeyPairSync("ed25519");
	const zero = x25519Public({ x: "00".repeat(32) });
	for (const [label, options] of [
		["types", { privateKey: alice, publicKey: ecPublic("P-256", PAIRS["P-256"][1]) }],
		[
			"curves",
			{
				privateKey: ecPrivate("P-521", PAIRS["P-521"][0]),
				publicKey: ecPublic("P-256", PAIRS["P-256"][1]),
			},
		],
		["public as private", { privateKey: bob, publicKey: bob }],
		["ed25519", { privateKey: ed.privateKey, publicKey: ed.publicKey }],
		["missing", {}],
		["null", { privateKey: null, publicKey: bob }],
		["small order", { privateKey: alice, publicKey: zero }],
	])
		show(`error ${label}`, () => crypto.diffieHellman(options));
	show("pem and jwk inputs", () =>
		crypto.diffieHellman({
			privateKey: alice.export({ format: "pem", type: "pkcs8" }),
			publicKey: { key: bob.export({ format: "jwk" }), format: "jwk" },
		}),
	);
	show("error options", () => crypto.diffieHellman(1));
	show("error callback", () =>
		crypto.diffieHellman({ privateKey: alice, publicKey: bob }, 1),
	);
	show("callback returns", () =>
		crypto.diffieHellman({ privateKey: alice, publicKey: bob }, (error, secret) =>
			console.log("callback", error, secret.toString("hex")),
		),
	);
	console.log("after callback form");
}

if (scenario === "sign") {
	for (const curve of Object.keys(PAIRS)) {
		const key = ecPrivate(curve, PAIRS[curve][0]);
		const publicKey = ecPublic(curve, PAIRS[curve][0]);
		for (const hash of ["sha256", "sha384", "sha512"])
			for (const dsaEncoding of ["der", "ieee-p1363"])
				show(`${curve} ${hash} ${dsaEncoding}`, () => {
					const signature = crypto.sign(hash, MESSAGE, { key, dsaEncoding });
					return [
						dsaEncoding === "der" ? signature[0] : signature.length,
						crypto.verify(hash, MESSAGE, { key: publicKey, dsaEncoding }, signature),
						crypto.verify(
							hash,
							Buffer.from("other"),
							{ key: publicKey, dsaEncoding },
							signature,
						),
					].join(" ");
				});
		show(`${curve} Sign stream`, () => {
			const signature = crypto.createSign("SHA384").update(MESSAGE).sign(key);
			return crypto.createVerify("SHA384").update(MESSAGE).verify(publicKey, signature);
		});
	}
	const publicKey = ecPublic("secp256k1", PAIRS.secp256k1[0]);
	for (const [hash, dsaEncoding, signature] of NODE_SIGNATURES) {
		const bytes = Buffer.from(signature, "hex");
		show(`node ${hash} ${dsaEncoding}`, () =>
			crypto.verify(hash, MESSAGE, { key: publicKey, dsaEncoding }, bytes),
		);
		bytes[bytes.length - 1] ^= 1;
		show(`node ${hash} ${dsaEncoding} tampered`, () =>
			crypto.verify(hash, MESSAGE, { key: publicKey, dsaEncoding }, bytes),
		);
	}
}

if (scenario === "ecdh") {
	show("prototype", () =>
		Object.getOwnPropertyNames(crypto.ECDH.prototype).sort().join(","),
	);
	show("lengths", () =>
		[crypto.createECDH.length, crypto.ECDH.length, crypto.ECDH.convertKey.length].join(
			",",
		),
	);
	show("without new", () => crypto.ECDH("secp256k1") instanceof crypto.ECDH);
	for (const curve of Object.keys(PAIRS)) {
		const name = NODE_CURVES[curve];
		const [a, b] = PAIRS[curve];
		const alice = crypto.createECDH(name);
		const bob = crypto.createECDH(name);
		show(`${name} set`, () => alice.setPrivateKey(b64(a.d)) === alice);
		bob.setPrivateKey(b64(b.d).toString("hex"), "hex");
		show(`${name} private`, () => alice.getPrivateKey("hex"));
		show(`${name} public`, () => alice.getPublicKey());
		show(`${name} compressed`, () => alice.getPublicKey("base64", "compressed"));
		show(`${name} hybrid`, () => alice.getPublicKey(null, "hybrid"));
		for (const format of ["uncompressed", "compressed", "hybrid"])
			show(`${name} secret from ${format}`, () =>
				alice.computeSecret(bob.getPublicKey(null, format)),
			);
		show(`${name} secret encodings`, () =>
			alice.computeSecret(bob.getPublicKey("hex"), "hex", "base64"),
		);
		show(`${name} convert`, () =>
			crypto.ECDH.convertKey(
				alice.getPublicKey("hex", "compressed"),
				name,
				"hex",
				"base64url",
				"hybrid",
			),
		);
		show(`${name} convert default`, () =>
			crypto.ECDH.convertKey(alice.getPublicKey(null, "compressed"), name),
		);
		show(`${name} invalid peer`, () => alice.computeSecret(Buffer.from([4, 1])));
		show(`${name} other curve peer`, () =>
			alice.computeSecret(
				crypto
					.createECDH(name === "secp521r1" ? "prime256v1" : "secp521r1")
					.generateKeys(),
			),
		);
	}
	const fresh = crypto.createECDH("secp384r1");
	show("public before keys", () => fresh.getPublicKey());
	show("private before keys", () => fresh.getPrivateKey());
	show("generate", () => {
		const publicKey = fresh.generateKeys("hex", "compressed");
		const peer = crypto.createECDH("secp384r1");
		peer.generateKeys();
		return [
			publicKey === fresh.getPublicKey("hex", "compressed"),
			fresh
				.computeSecret(peer.getPublicKey())
				.equals(peer.computeSecret(fresh.getPublicKey())),
			fresh.getPublicKey().length,
		].join(" ");
	});
	show("short private key", () => {
		const ecdh = crypto.createECDH("secp256k1");
		ecdh.setPrivateKey(Buffer.from("05", "hex"));
		return `${ecdh.getPrivateKey("hex")} ${ecdh.getPublicKey("hex")}`;
	});
	show("zero private key", () =>
		crypto.createECDH("prime256v1").setPrivateKey(Buffer.alloc(32)),
	);
	show("large private key", () =>
		crypto.createECDH("prime256v1").setPrivateKey(Buffer.alloc(32, 0xff)),
	);
	show("long private key", () =>
		crypto.createECDH("prime256v1").setPrivateKey(Buffer.alloc(33, 1)),
	);
	show("bad format", () => fresh.getPublicKey(null, "squashed"));
	show("bad curve", () => crypto.createECDH("P-256"));
	show("curve type", () => crypto.createECDH(1));
	show("set public key", () => {
		const ecdh = crypto.createECDH("secp384r1");
		return [
			ecdh.setPublicKey(fresh.getPublicKey("hex", "compressed"), "hex") === ecdh,
			ecdh.getPublicKey().equals(fresh.getPublicKey()),
		].join(" ");
	});
	show("public key only secret", () => {
		const ecdh = crypto.createECDH("secp384r1");
		ecdh.setPublicKey(fresh.getPublicKey());
		return ecdh.computeSecret(fresh.getPublicKey());
	});
	show("public key only private", () => {
		const ecdh = crypto.createECDH("secp384r1");
		ecdh.setPublicKey(fresh.getPublicKey());
		return ecdh.getPrivateKey();
	});
	show("mismatched key pair", () => {
		const ecdh = crypto.createECDH("secp384r1");
		ecdh.generateKeys();
		ecdh.setPublicKey(fresh.getPublicKey());
		return ecdh.computeSecret(Buffer.from([4, 1]));
	});
	show("replaced private key secret", () => {
		const [a, b] = PAIRS["P-256"];
		const bob = crypto.createECDH("prime256v1");
		bob.setPrivateKey(b64(b.d));
		const ecdh = crypto.createECDH("prime256v1");
		ecdh.generateKeys();
		ecdh.computeSecret(bob.getPublicKey());
		ecdh.setPrivateKey(b64(a.d));
		return ecdh.computeSecret(bob.getPublicKey());
	});
	show("restored key pair", () => {
		const ecdh = crypto.createECDH("secp384r1");
		const own = ecdh.generateKeys();
		ecdh.setPublicKey(fresh.getPublicKey());
		ecdh.setPublicKey(own);
		return ecdh.computeSecret(fresh.getPublicKey()).equals(fresh.computeSecret(own));
	});
	show("set public key bad point", () =>
		crypto.createECDH("secp384r1").setPublicKey(Buffer.from([4, 1])),
	);
	show("convert bad curve", () =>
		crypto.ECDH.convertKey(fresh.getPublicKey(), "secp256r1"),
	);
	show("convert bad point", () =>
		crypto.ECDH.convertKey(Buffer.from([4, 1]), "secp384r1"),
	);
}

if (scenario === "web-push") {
	// RFC 8291 appendix A through createECDH and hkdfSync, the web-push package's path.
	const asPublic = b64(
		"BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
	);
	const uaPublic = b64(
		"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
	);
	const auth = b64("BTBZMqHH6r4Tts7J_aSIgg");
	const salt = b64("DGv6ra1nlYgDCS1FRnbzlw");
	const sender = crypto.createECDH("prime256v1");
	sender.setPrivateKey(b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
	console.log(sender.getPublicKey().equals(asPublic));
	const secret = sender.computeSecret(uaPublic);
	const ikm = Buffer.from(
		crypto.hkdfSync(
			"sha256",
			secret,
			auth,
			Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]),
			32,
		),
	);
	const cek = Buffer.from(
		crypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16),
	);
	const nonce = Buffer.from(
		crypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12),
	);
	const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
	const ciphertext = Buffer.concat([
		cipher.update("When I grow up, I want to be a watermelon"),
		cipher.update(Buffer.from([2])),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	const header = Buffer.alloc(21);
	salt.copy(header);
	header.writeUInt32BE(4096, 16);
	header[20] = asPublic.length;
	console.log(Buffer.concat([header, asPublic, ciphertext]).toString("base64url"));
}

// Maligator signatures, which the test verifies with Node.
if (scenario === "signatures") {
	for (const curve of ["secp256k1", "P-521"])
		for (const [hash, dsaEncoding] of [
			["sha256", "der"],
			["sha512", "ieee-p1363"],
		])
			console.log(
				curve,
				hash,
				dsaEncoding,
				crypto
					.sign(hash, MESSAGE, { key: ecPrivate(curve, PAIRS[curve][0]), dsaEncoding })
					.toString("hex"),
			);
}
