import crypto from "node:crypto";
const scenario = process.env.NODE_CRYPTO_RSA_CASE;
const hex = (buffer) => Buffer.from(buffer).toString("hex");
function show(label, run) {
	try {
		const value = run();
		console.log(label, typeof value === "object" ? hex(value) : value);
	} catch (error) {
		console.log(label, "throws", error.name, error.code);
	}
}

// Fixed fictional keys, generated once with Node: 1024 and 2048 bits.
const PEM_1024 = `-----BEGIN PRIVATE KEY-----
MIICdwIBADANBgkqhkiG9w0BAQEFAASCAmEwggJdAgEAAoGBALglmvrEIE8ItA81
+UWTbtVKbn1+p5qViFZrcUjGKEVsuiCFxmWfOudoP//43tyVndNDOZ4mTQTyX1Yk
Nn53DmxXe3LuPU1b0OpFXiHxWaywxAoElwrJ6y5FOsqg1Jir+apyix+z00jSOCnJ
iaxr6W51xmZ19xTy5gA0jFiL7j15AgMBAAECgYBo4cpOj4xTV4KuszAhx6I1y2n5
Aj1V11tK1XE1YN+pAw9T3L2uPa3gBUmGcmoEuxakMELN58SwT5erSX7cMtU8OnBv
BPMI5eOIdSB9Z90OHT1Z3c2ulSavhSZKPNXLvDwaH0y+DbUscjP18/scsrZewhqv
O4QxyYbhzJgfsy0wgQJBAODZduLJ3e/80u+V/o1cS1v7cxt1UTfoSWHJehcW277w
3/0mqEgsWIB1iyQ84lN2BmGyYHYSqC89M8TpjmYvEvECQQDRqJQ/nWU5Mo/bwlif
UVw9hFk/H9DM8yLObhotokX+7cRFBZDQURefKsoZr1o0FRvFCH/JurQlv8dNhC+U
acMJAkEA2LcA7Slf7fUiYaWSSTFRuQAsO6TheR87yzJjqGlxtyF24gomXBnR205v
o6fDBGpXUEaaznLBA3bbtMjfZQGuIQJBAKiAlKWMGo6d1IEK8a8Z9Mh8Vj4lk+sk
fhTq6J9EjH0XG2dd0cWbZyDFgyihhh3V2TvCWPII3EB6ofPrCVJ+rgECQDx1gu7Q
LpfCQ2OiBC5qA43FmTwQdsEpl3TpeyuaDQD8zaW9ePdfKrCj/rLIXGav4jNSmCLI
e2EBVtbrP1Q8uxY=
-----END PRIVATE KEY-----
`;
// PEM_1024 under the passphrase "secret".
const ENCRYPTED_PEM_1024 = `-----BEGIN ENCRYPTED PRIVATE KEY-----
MIIC5TBfBgkqhkiG9w0BBQ0wUjAxBgkqhkiG9w0BBQwwJAQQ1ewbkKNRigZhLca4
jcdxCQICCAAwDAYIKoZIhvcNAgkFADAdBglghkgBZQMEASoEECa9re412MBgPJH+
/m2gEPIEggKAdZGEcu5ZbmxZ/LZhIym2VDO3jeRTAXnZOSTRTK0HbpKSQFCdCx8h
1vRL1dTdSnZQhdCIj/Zk708rN698jvtJuvdRQ4UmLa/AQR7CtnUpnykV0JIsQ8c2
VycgtAT6ewhuh4C6h8KbaHAQNGHZW5KHY8OURlWT1qDMPgoKNzrVi6UvUQUzbXxL
jOqZBON22MEZPwNu9SvoU1xjxaxgTxofY+9tnEckr6B8vNDsijzpdXQ4U7wC+3P/
klUHk7KRJNq1mzgxLm85zUgBjmSikb91dEaqOHEp/WLXBqGby8Upr0S4yWwFGWvC
/ds53cJh8Vd6rV+M2zzATcvJZOIlvFjtWUtU1538rkv/z9/aIdy2ZMOX5PMXyTSw
u/gXIr6OAFtN9khFjb7BjgQJixpqFdvSA6e6hbHsCfkpUY+GJlrXLVTUNy3uDuz6
6jM3T2d3hvvtBgRtZEoS99ubRjFrBwzzWBVVRaPoRs0FnvI2YyEuz+DalDlBzHV+
ZX3qx6n62oZb8bceLLrVAPnZU6sPmpNH7V5ArljNRODWH1xMRQtVfLXyu13dqJ3F
nAJYJ+n4nr8TTlEhH3NF10Tf5gtEnfU7p2LkxmfU2kCY1YI7H2fx9nRf1hqqmWnW
ka/fN51ouRcm9khTAm/R40clUG0eRRSWqzyalhl6V04MB9dUdsMMtTyMXVaKp/JX
Y1mJLO7G5rz+Di/Tgb9U+SnHnNCcJ/2KCxej6VhLWSyJfXkbnhwphlnIZ9fVumJG
vLbHgypwjAWk/xSlK8aR6piNryjx/6CL27BHcpkkLUhyM+OXVJRNxOqsJRy/pysz
QasRtChBdlDixCJRYhjimj6yKz+kMYj/RQ==
-----END ENCRYPTED PRIVATE KEY-----
`;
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
const privateKey = crypto.createPrivateKey(PEM_1024);
const publicKey = crypto.createPublicKey(privateKey);
const largeKey = crypto.createPrivateKey(PEM_2048);
const MESSAGE = Buffer.from("maligator rsa");
const {
	RSA_PKCS1_PADDING,
	RSA_NO_PADDING,
	RSA_PKCS1_OAEP_PADDING,
	RSA_PKCS1_PSS_PADDING,
	RSA_PSS_SALTLEN_DIGEST,
	RSA_PSS_SALTLEN_MAX_SIGN,
	RSA_PSS_SALTLEN_AUTO,
} = crypto.constants;

// Encryption options paired with the decryption options that undo them.
const OAEP_CASES = {
	"oaep default": [{}, {}],
	"oaep sha256": [{ oaepHash: "sha256" }, { oaepHash: "sha256" }],
	"oaep sha224 label": [
		{ oaepHash: "sha224", oaepLabel: Buffer.from("label") },
		{ oaepHash: "SHA224", oaepLabel: new Uint8Array(Buffer.from("label")) },
	],
	"oaep sha384 hex label": [
		{ oaepHash: "sha384", oaepLabel: "6c6162656c", encoding: "hex" },
		{ oaepHash: "RSA-SHA384", oaepLabel: Buffer.from("label") },
	],
	pkcs1: [{ padding: RSA_PKCS1_PADDING }, { padding: RSA_PKCS1_PADDING }],
};

// Ciphertexts Node made with the fixed keys: OAEP is randomized, so Maligator decrypts them.
const NODE_CIPHERTEXTS = {
	"oaep sha1": [
		privateKey,
		{},
		"a512fd1b25073c19ea984d5a6f70a1402c8cef2e02b072faf0b9bd9bad729adf421f956fab6e2a6b671c7b80685e61897bf12f72009f53ac42b0ad41010ea4a2276ba541e0ea57c936a0757b81f3dd81924c9a2a2d79a1f3bba89f398619edc2a3dd289d32dc20508321f0eb68472c13944363473cfcfc6b5b786049685ce246",
	],
	"oaep sha256 label": [
		privateKey,
		{ oaepHash: "sha256", oaepLabel: Buffer.from("label") },
		"3b77e09fdbe2cc89ecc20c26a01bc670f1d73f77db4ba8ca722ab2811ef3ffc2bf6c6b14ac3d68afcc3257b81ec5fe1e5349032bd23c6c5396b06c9df8a5adb116d3d6a68bccb2724caad22a64539be01c217df4f49620c4d00cc06fad80f31d3a51a1e1cfe8fd54ad390822c0a73db82a119daf2acb7129fc11d803de2ad16f",
	],
	"oaep sha512 2048": [
		largeKey,
		{ oaepHash: "sha512" },
		"58c00963af8437de95d0abbdfc46a6664f48eceab4e7bdd2d41c57c831c1e4ca95291e82a99e16aa9d0196acbac4b3d2947452060802f0d12a6f7876edaeda589fbca1f700a8f87b417d57ec9eb952f638e71defd990aefe12e879ca2947d0296e7b4e3e38564cdcd3607d2c7eeba367d80c244be161f4684b0afcc258ed11908ead6d90fe8335a16e65663b5ce43ca500c2e33e861ffd1e497484fbd1a745bf2015b324a26c216c1e0288a75d1795fbb4b448d65b8bee31f55bb85d13b7fac39c3dea68d0cdb6f27f1a5a2b7804d7c2f67504042646f1ce38087f56b70c69e50d5eb4cc50c02018719c9b4ce0910a7a877b7e516e2c55096685215a15f0f363",
	],
	pkcs1: [
		privateKey,
		{ padding: RSA_PKCS1_PADDING },
		"548862f93bb2031272f23a21d0b8c046d35c92c4df8368e244f494afb9794562c2dadf8e23e5406ec8c01d5931f52db3eb528fae526091d562b62eb0de7e14ad11a5ab113b3cd3e0c8a93ae344213eb2cbd7e0148219636a60a6c7f2a4b6eeca3a16544f2754b4c960fa12d8284a62561cf34bf3344a96c0ea7e61459a70c0f0",
	],
};

if (scenario === "roundtrip") {
	for (const [label, [encrypt, decrypt]] of Object.entries(OAEP_CASES)) {
		show(label, () => {
			const ciphertext = crypto.publicEncrypt({ key: publicKey, ...encrypt }, MESSAGE);
			return crypto
				.privateDecrypt({ key: privateKey, ...decrypt }, ciphertext)
				.toString();
		});
	}
	const keyForms = {
		KeyObject: publicKey,
		"private KeyObject": privateKey,
		"spki PEM": publicKey.export({ type: "spki", format: "pem" }),
		"pkcs1 PEM buffer": Buffer.from(publicKey.export({ type: "pkcs1", format: "pem" })),
		"private PEM": PEM_1024,
		"spki DER": {
			key: publicKey.export({ type: "spki", format: "der" }),
			format: "der",
			type: "spki",
		},
		"pkcs1 DER": {
			key: publicKey.export({ type: "pkcs1", format: "der" }),
			format: "der",
			type: "pkcs1",
		},
		JWK: { key: publicKey.export({ format: "jwk" }), format: "jwk" },
	};
	for (const [label, key] of Object.entries(keyForms)) {
		show(`public ${label}`, () =>
			crypto.privateDecrypt(privateKey, crypto.publicEncrypt(key, MESSAGE)).toString(),
		);
	}
	const privateForms = {
		KeyObject: privateKey,
		PEM: PEM_1024,
		"pkcs1 DER": {
			key: privateKey.export({ type: "pkcs1", format: "der" }),
			format: "der",
			type: "pkcs1",
		},
		JWK: { key: privateKey.export({ format: "jwk" }), format: "jwk" },
		"encrypted PEM": { key: ENCRYPTED_PEM_1024, passphrase: "secret" },
	};
	for (const [label, key] of Object.entries(privateForms)) {
		show(`private ${label}`, () =>
			crypto.privateDecrypt(key, crypto.publicEncrypt(publicKey, MESSAGE)).toString(),
		);
	}
	show("2048-bit oaep sha512", () =>
		crypto
			.privateDecrypt(
				{ key: largeKey, oaepHash: "sha512" },
				crypto.publicEncrypt({ key: largeKey, oaepHash: "sha512" }, MESSAGE),
			)
			.toString(),
	);
	show("string buffer", () =>
		crypto.privateDecrypt(privateKey, crypto.publicEncrypt(publicKey, "text")).toString(),
	);
	show(
		"empty message",
		() =>
			crypto.privateDecrypt(privateKey, crypto.publicEncrypt(publicKey, Buffer.alloc(0)))
				.length,
	);
	show("ciphertext length", () => crypto.publicEncrypt(publicKey, MESSAGE).length);
	show("returns a Buffer", () =>
		Buffer.isBuffer(crypto.publicEncrypt(publicKey, MESSAGE)),
	);
}

if (scenario === "node-ciphertexts") {
	for (const [label, [key, options, ciphertext]] of Object.entries(NODE_CIPHERTEXTS)) {
		show(label, () =>
			crypto
				.privateDecrypt({ key, ...options }, Buffer.from(ciphertext, "hex"))
				.toString(),
		);
	}
}

// Type-1 and unpadded operations are deterministic, and so is PKCS#1 v1.5 implicit rejection.
if (scenario === "deterministic") {
	const signed = crypto.privateEncrypt(privateKey, MESSAGE);
	show("privateEncrypt pkcs1", () => signed);
	show("publicDecrypt pkcs1", () => crypto.publicDecrypt(publicKey, signed).toString());
	show("publicDecrypt with the private key", () =>
		crypto.publicDecrypt(PEM_1024, signed).toString(),
	);
	show("privateEncrypt empty", () => crypto.privateEncrypt(privateKey, Buffer.alloc(0)));
	const block = Buffer.alloc(128, 0x5a);
	block[0] = 0;
	const raw = crypto.privateEncrypt({ key: privateKey, padding: RSA_NO_PADDING }, block);
	show("privateEncrypt none", () => raw);
	show("publicDecrypt none", () =>
		crypto.publicDecrypt({ key: publicKey, padding: RSA_NO_PADDING }, raw),
	);
	const encrypted = crypto.publicEncrypt(
		{ key: publicKey, padding: RSA_NO_PADDING },
		block,
	);
	show("publicEncrypt none", () => encrypted);
	show("privateDecrypt none", () =>
		crypto.privateDecrypt({ key: privateKey, padding: RSA_NO_PADDING }, encrypted),
	);
	show("privateDecrypt short none", () =>
		crypto.privateDecrypt(
			{ key: privateKey, padding: RSA_NO_PADDING },
			Buffer.from([1, 2, 3]),
		),
	);
	for (const fill of [0x00, 0x07, 0x42]) {
		const ciphertext = Buffer.alloc(128, fill);
		ciphertext[0] = 0x11;
		show(`pkcs1 implicit rejection ${fill}`, () =>
			crypto.privateDecrypt({ key: privateKey, padding: RSA_PKCS1_PADDING }, ciphertext),
		);
	}
	show("pkcs1 implicit rejection short", () =>
		crypto.privateDecrypt(
			{ key: privateKey, padding: RSA_PKCS1_PADDING },
			Buffer.from([9, 9]),
		),
	);
	show("padding coerced from a string", () =>
		crypto.privateEncrypt({ key: privateKey, padding: "1" }, MESSAGE),
	);
}

// Type-1 blocks with each defect OpenSSL reports separately, made with unpadded privateEncrypt.
function typeOneBlock(head, fillLength, rest) {
	const block = Buffer.alloc(128, 0);
	Buffer.from(head).copy(block);
	block.fill(0xff, head.length, head.length + fillLength);
	Buffer.from(rest).copy(block, head.length + fillLength);
	return crypto.privateEncrypt({ key: privateKey, padding: RSA_NO_PADDING }, block);
}

if (scenario === "errors") {
	const ff = Buffer.alloc(128, 0xff);
	const cases = {
		"oaep message too long": () => crypto.publicEncrypt(publicKey, Buffer.alloc(87)),
		"oaep longest message": () =>
			crypto.publicEncrypt(publicKey, Buffer.alloc(86)).length,
		"oaep sha512 on 1024 bits": () =>
			crypto.publicEncrypt({ key: publicKey, oaepHash: "sha512" }, Buffer.alloc(0)),
		"oaep decrypt sha512 on 1024 bits": () =>
			crypto.privateDecrypt(
				{ key: privateKey, oaepHash: "sha512" },
				Buffer.alloc(128, 1),
			),
		"oaep bad ciphertext": () => crypto.privateDecrypt(privateKey, Buffer.alloc(128, 7)),
		"oaep label mismatch": () =>
			crypto.privateDecrypt(
				{ key: privateKey, oaepLabel: Buffer.from("b") },
				crypto.publicEncrypt({ key: publicKey, oaepLabel: Buffer.from("a") }, MESSAGE),
			),
		"oaep hash mismatch": () =>
			crypto.privateDecrypt(
				{ key: privateKey, oaepHash: "sha256" },
				crypto.publicEncrypt(publicKey, MESSAGE),
			),
		"ciphertext too long": () => crypto.privateDecrypt(privateKey, Buffer.alloc(129, 1)),
		"ciphertext not below the modulus": () => crypto.privateDecrypt(privateKey, ff),
		"empty ciphertext": () => crypto.privateDecrypt(privateKey, Buffer.alloc(0)),
		"pkcs1 message too long": () =>
			crypto.publicEncrypt(
				{ key: publicKey, padding: RSA_PKCS1_PADDING },
				Buffer.alloc(118),
			),
		"privateEncrypt too long": () => crypto.privateEncrypt(privateKey, Buffer.alloc(118)),
		"none too short": () =>
			crypto.publicEncrypt(
				{ key: publicKey, padding: RSA_NO_PADDING },
				Buffer.alloc(100),
			),
		"none too long": () =>
			crypto.privateEncrypt(
				{ key: privateKey, padding: RSA_NO_PADDING },
				Buffer.alloc(129),
			),
		"none not below the modulus": () =>
			crypto.publicEncrypt({ key: publicKey, padding: RSA_NO_PADDING }, ff),
		"publicDecrypt not below the modulus": () => crypto.publicDecrypt(publicKey, ff),
		"type 1 leading byte": () =>
			crypto.publicDecrypt(publicKey, typeOneBlock([1, 1], 100, [0, 0x41])),
		"type 1 block type 2": () =>
			crypto.publicDecrypt(publicKey, typeOneBlock([0, 2], 100, [0, 0x41])),
		"type 1 bad fill": () =>
			crypto.publicDecrypt(publicKey, typeOneBlock([0, 1], 5, [0x33])),
		"type 1 no separator": () =>
			crypto.publicDecrypt(publicKey, typeOneBlock([0, 1], 126, [])),
		"type 1 short fill": () =>
			crypto.publicDecrypt(publicKey, typeOneBlock([0, 1], 5, [0, 0x41])),
		"type 1 empty message": () =>
			crypto.publicDecrypt(publicKey, typeOneBlock([0, 1], 125, [0])).length,
		"publicEncrypt x931": () =>
			crypto.publicEncrypt({ key: publicKey, padding: 5 }, MESSAGE),
		"publicEncrypt sslv23": () =>
			crypto.publicEncrypt({ key: publicKey, padding: 2 }, MESSAGE),
		"publicEncrypt -1": () =>
			crypto.publicEncrypt({ key: publicKey, padding: -1 }, MESSAGE),
		"privateDecrypt x931": () =>
			crypto.privateDecrypt({ key: privateKey, padding: 5 }, Buffer.alloc(128, 1)),
		"privateEncrypt oaep": () =>
			crypto.privateEncrypt(
				{ key: privateKey, padding: RSA_PKCS1_OAEP_PADDING },
				MESSAGE,
			),
		"privateEncrypt x931": () =>
			crypto.privateEncrypt({ key: privateKey, padding: 5 }, MESSAGE),
		"privateEncrypt pss": () =>
			crypto.privateEncrypt({ key: privateKey, padding: 6 }, MESSAGE),
		"publicDecrypt oaep": () =>
			crypto.publicDecrypt({ key: publicKey, padding: RSA_PKCS1_OAEP_PADDING }, ff),
		"publicDecrypt pss": () => crypto.publicDecrypt({ key: publicKey, padding: 6 }, ff),
		"unknown oaepHash": () =>
			crypto.publicEncrypt({ key: publicKey, oaepHash: "nope" }, MESSAGE),
		"oaepHash number": () =>
			crypto.publicEncrypt({ key: publicKey, oaepHash: 5 }, MESSAGE),
		"oaepLabel number": () =>
			crypto.publicEncrypt({ key: publicKey, oaepLabel: 5 }, MESSAGE),
		"buffer number": () => crypto.publicEncrypt(publicKey, 5),
		"key undefined": () => crypto.publicEncrypt(undefined, MESSAGE),
		"privateDecrypt public key": () =>
			crypto.privateDecrypt(publicKey, Buffer.alloc(128)),
		"privateEncrypt public key": () => crypto.privateEncrypt(publicKey, MESSAGE),
		"EC key": () =>
			crypto.publicEncrypt(
				crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey,
				MESSAGE,
			),
		"encrypted PEM without passphrase": () =>
			crypto.privateDecrypt(ENCRYPTED_PEM_1024, Buffer.alloc(128)),
	};
	for (const [label, run] of Object.entries(cases)) show(label, run);
}

if (scenario === "encryption-labels") console.log(Object.keys(OAEP_CASES).join("\n"));

// Randomized ciphertexts, which the test decrypts with Node.
if (scenario === "encrypted") {
	for (const [label, [encrypt]] of Object.entries(OAEP_CASES)) {
		console.log(
			label,
			hex(crypto.publicEncrypt({ key: publicKey, ...encrypt }, MESSAGE)),
		);
	}
}

// Node decrypts the "encrypted" lines Maligator printed.
if (scenario === "decrypt") {
	for (const line of process.env.NODE_CRYPTO_RSA_CIPHERTEXTS.trim().split("\n")) {
		const label = line.slice(0, line.lastIndexOf(" "));
		const [, decrypt] = OAEP_CASES[label];
		show(label, () =>
			crypto
				.privateDecrypt(
					{ key: privateKey, ...decrypt },
					Buffer.from(line.slice(label.length + 1), "hex"),
				)
				.toString(),
		);
	}
}

// PSS signatures Node made with the fixed keys; the label names the key size, hash and salt.
const NODE_PSS_SIGNATURES = {
	"pss sha256 1024 max":
		"5d1c228a330bef5d95b7078c935551286c208bc22ed589642d43e20041a9537eca6355167eec1122a0c1577f476d02d93408ad3e6718e35fa0c783f8431e8b1715fa13c1d05810398083e860fbddd7bb481db81b16d2f51dbaf622ef39e19816686d8b71909e37c753abc0e9e454dc6afec88999c0bdf576d2f4d2b5b34de7ad",
	"pss sha1 1024 salt 10":
		"4f9d46a347e30a146f67584491fc110c4ea26c308999a4a27e040716ce6ef8db6314951b6903623615c591856cb11ca6919377754252c436db64c3a7ecd3f3ae5c2a268a74ac784329f6c2c214050ac053e519b7dd7cf7bda23be66155e05ed73db26c6f8f10b9e71a39737c5dce3654c8d66be1631628f8dc897d99dcdd7925",
	"pss sha224 1024 digest":
		"4778744c93a63ed1a4e77ab6482e5dc64bba10a65720c0be5c17fcaef36c5ea0b25b2d19e5c710c7d59de892a112dcc466869acd396005de02a6f8f1390797df4317959c42d2db59a203c9c201f55ca3f40bcc9449b55e8f920d0d03080315b2c4910342b3c09dd55f493a7faa8d3530779c8c76ed2b5746bfd08d491022101d",
	"pss sha384 2048 salt 0":
		"b727008af70b6ad89655fc614d112ac1c9b8cbcd3256d91d8abbe5b4cc66b31c9049f7942a64db8c0d388a24e3dddfed8f1f50fe57694af3f293255f21cc293292e9453aa4f8a5316e483e73135cfb31c5e6545342828f36599a2f56f6a4cc825051b1159f4fccdc036ba124e1aae4f5c5e9b7b93e851fb373014fe12402e453b7d0239c57ea974f3aa0c8e18e6e8dfbb14dcf882b6afb722a4effc292d1b6910e49c8f8cc472a53274b8a85bf329d39a18e8717de4f80ed7ff87c837b622ebd3d5faffce5fe4b44dfa5d0c20fc24c891f1c2ce3779892d3fe0713c1ab5c564efa0fc22f8f66674ae9e1995a2c5a9c966bd8ed1a429f56b2f6df55a3915d82cd",
	"pss sha256 2048 max":
		"4f26bd84a355ef2fc4f15aef9317cc9f30302c8ff2916729c627945b24aa078bf7f61004069744827d8a0260ef306e73b9fdd68927aed3a1ee8b4a3862c6221896943e0cf59f5e95190b1c2dd903d0eede2c6b73f0ffb0f4ca60dc24c840f48e8451be98dd1320699d4af2b9aed4716a14669abfdcd23a7d7d83e1f704b4f7120c7c5b748e63f989256ab3746b86adb2f7a373102d6c0fbda6c10d353dccad034fdd86ce316cede968b322e0cbb21a8d38b02103aff6ee4ad87ee9114e9a2858da1af6be23ac2e3f596317ca54b7fc314652c022e5bcf2192dba4c040bc10b16d020c73025c1eb9c9b0c22dc3a8489a180080454565297c517f842281fe71884",
	"pss sha512 2048 digest":
		"a7498b4e013e0a40bf3ae8126d07472eb27f0bae48bef76fb6c48bff932291eb29a0b9c39643e9e9f9d5d9f69a8250abfa7102ef81e996bbb402d861b8f3564878e5a25986cdee9854fada8e3324858bce986236a258812bdd14ea4ccb18060f3a8d8f37b787e08458b074ea1e9e654b464bee55ab7610528bd3e9557f1af427474fd7fa07e215b014e8f10fec105b37b4a3c84deb8a3b3bad406cc4d01a0bdeafc14330c283dd59c4cdfc3aae31d676025c47319fa38262dd7259a895d12fa9521577df2706640768be28d107f05a693a36a5e3fae4a56dea9cd6f1b92f6928cfc3724bfa5eb2dca327cb8f90c2968e5c3a63cbca1f776eaf5698f3680fce0c",
};
const pssSalt = (label) =>
	label.endsWith("max")
		? RSA_PSS_SALTLEN_MAX_SIGN
		: label.endsWith("digest")
			? RSA_PSS_SALTLEN_DIGEST
			: Number(label.split(" ").at(-1));
const signingKey = (label) => (label.includes(" 1024 ") ? privateKey : largeKey);

// PKCS#1 v1.5 signatures are deterministic, including the hashes and key sizes ring refuses.
if (scenario === "generate") {
	for (const modulusLength of [511, 512, 1000, 1025]) {
		show(`generate ${modulusLength} bits`, () => {
			const pair = crypto.generateKeyPairSync("rsa", { modulusLength });
			const { modulusLength: bits, publicExponent } = pair.publicKey.asymmetricKeyDetails;
			return `${bits} ${publicExponent}`;
		});
	}
	const { publicKey: small, privateKey: smallPrivate } = crypto.generateKeyPairSync(
		"rsa",
		{
			modulusLength: 512,
		},
	);
	for (const [label, padding] of [
		["pkcs1", RSA_PKCS1_PADDING],
		["pss", RSA_PKCS1_PSS_PADDING],
	]) {
		for (const hash of ["sha256", "sha512"]) {
			show(`512 bits ${label} ${hash}`, () =>
				crypto.verify(
					hash,
					MESSAGE,
					{ key: small, padding },
					crypto.sign(hash, MESSAGE, { key: smallPrivate, padding }),
				),
			);
		}
	}
	for (const oaepHash of ["sha1", "sha256"]) {
		show(`512 bits oaep ${oaepHash}`, () =>
			crypto
				.privateDecrypt(
					{ key: smallPrivate, oaepHash },
					crypto.publicEncrypt({ key: small, oaepHash }, MESSAGE),
				)
				.toString(),
		);
	}
	crypto.generateKeyPair("rsa", { modulusLength: 384 }, (error) =>
		console.log("generateKeyPair 384 bits", error.name, error.code),
	);
}

// A fixed fictional rsa-pss key restricted to SHA-256 and 32-byte salts, with a Node signature.
const RSA_PSS_PEM = `-----BEGIN PRIVATE KEY-----
MIICqwIBADBBBgkqhkiG9w0BAQowNKAPMA0GCWCGSAFlAwQCAQUAoRwwGgYJKoZI
hvcNAQEIMA0GCWCGSAFlAwQCAQUAogMCASAEggJhMIICXQIBAAKBgQCpdTseDuLA
0WgO6m8jJgDwRfAnNNfs9uO4woK5v7YRD8/MlQB+DRe2kgsUnH9AdzLjqBS9W+f1
RxCkr430dwrJcQ6Kq7kufdwKR8JeCNSgo6aAvNrPkIBICfQyMjxUrcEaOvEIJXiI
4Rq/2eUxpG0FWdZpq2TJvN6U7DDHghCIZQIDAQABAoGBAJ0nFR45G91J1sEOdOcZ
1YD+u0sA3Mbr6CBucyGkQ0rraQEHph9AMR+lrRT+VZ0Jbm5mcGV0GFgGAc9Y58Mx
qxPGmA99VXIyuTV0/BUXbqjzVTiBF+R7X27mGDmJ7PH1SVm5pk8Rd9pHp2uvdODa
cMj7TkWjlMlPvqvTwqQgOMDBAkEA4Hqah99sDFafp39qEGCrtCtCpm4xzYT9KUJR
j88af/wYTkEBSN6b8y+aUDhIoTS8HnWjWSKT9G3FnxQeIzhSvQJBAMFAxmSLNO9H
VIMOn0bSyy+HdUoWblqZU9WjPxFpg0HDSwzKrXl6u2xKLFuNFShhTjF/7Ew7zdPL
4nBfjtBn+skCQQDJfEKIAnow+O+EoFDLMnnr1YiVagM5vUyeY/BhbDsU9Wm7k41b
orPHq8qOhnZqe7L+hAiCUQ8MLhtblesXIc7hAkAGtJqtrm7dxpnWGlHIgVPviEG3
mmOl3SAdj5aGoiSdyYr3HKk8R9fs//3eB10uk4HFEe0/D+wqZy6qO4aXEKSRAkAy
9K2YKCeaZlwDaPm2b9umU9zPa6d7hr50ea5OJ97csBwW+nbNo/oRABddadq7ck43
/i16tBSCHJFFmjoZuwuY
-----END PRIVATE KEY-----
`;
const RSA_PSS_SIGNATURE =
	"674a951a3fe036bf882cc719814fcdffd50f152790229b71cbcf8e1b16dfe78bbb514fcfa08d842693ae6a6ac871d3fdabbdddd32459a155c24ec5fc91e493a198c5f4a01d7d18b9e5fc8790624d63913c26fc4e4965191d6ccd49ea759c687641066af5a845adada7990d3d8933e66bbe714863396650678234985335498aa8";

if (scenario === "rsa-pss") {
	const json = (value) =>
		JSON.stringify(value, (_, item) => (typeof item === "bigint" ? String(item) : item));
	const algorithmOf = (key) => {
		const der = key.export({ type: "spki", format: "der" });
		return hex(der.subarray(3, 5 + der[4]));
	};
	const generate = (options) =>
		crypto.generateKeyPairSync("rsa-pss", { modulusLength: 1024, ...options });
	for (const [label, options] of [
		["unrestricted", {}],
		["sha256", { hashAlgorithm: "sha256" }],
		["mgf1 sha256", { mgf1HashAlgorithm: "sha256" }],
		["salt 16", { saltLength: 16 }],
		["salt 70000", { saltLength: 70000 }],
		[
			"sha384 salt 20",
			{ hashAlgorithm: "sha384", mgf1HashAlgorithm: "sha384", saltLength: 20 },
		],
	]) {
		show(`generate ${label}`, () => {
			const { publicKey, privateKey } = generate(options);
			const pem = privateKey.export({ type: "pkcs8", format: "pem" });
			const reimported = crypto.createPrivateKey(pem);
			return [
				publicKey.asymmetricKeyType,
				json(publicKey.asymmetricKeyDetails),
				algorithmOf(publicKey),
				reimported.asymmetricKeyType,
				json(reimported.asymmetricKeyDetails),
				crypto.createPublicKey(reimported).equals(publicKey),
			].join(" ");
		});
	}
	for (const [label, options] of [
		["hash type", { hashAlgorithm: 1, mgf1HashAlgorithm: 2 }],
		["mgf1 type", { mgf1HashAlgorithm: 1 }],
		["salt before hash", { hashAlgorithm: 1, saltLength: -1 }],
		["salt float", { saltLength: 1.5 }],
		["salt string", { saltLength: "1" }],
		["unknown hash", { hashAlgorithm: "nope", mgf1HashAlgorithm: "nope" }],
		["unknown mgf1", { mgf1HashAlgorithm: "nope" }],
	]) {
		show(`generate ${label}`, () => generate(options));
	}

	const { publicKey, privateKey } = generate({ hashAlgorithm: "sha384", saltLength: 20 });
	const signed = (hash, options = {}) =>
		crypto.sign(hash, MESSAGE, { key: privateKey, ...options });
	const verifies = (hash, options, signature) =>
		crypto.verify(hash, MESSAGE, { key: publicKey, ...options }, signature);
	show("restricted default", () => verifies(null, {}, signed(null)));
	show("restricted signs with its salt", () =>
		verifies("sha384", { saltLength: 20 }, signed(null)),
	);
	show("restricted salt 30", () =>
		verifies("sha384", { saltLength: 30 }, signed("sha384", { saltLength: 30 })),
	);
	show("restricted digest salt", () =>
		verifies(null, {}, signed(null, { saltLength: -1 })),
	);
	show("restricted verify recovers the salt", () =>
		verifies(
			null,
			{ saltLength: RSA_PSS_SALTLEN_AUTO },
			signed(null, { saltLength: 30 }),
		),
	);
	show("restricted max salt", () =>
		signed(null, { saltLength: RSA_PSS_SALTLEN_MAX_SIGN }),
	);
	show("restricted sha256", () => signed("sha256"));
	show("restricted salt 10", () => signed("sha384", { saltLength: 10 }));
	show("restricted pkcs1", () => signed("sha384", { padding: RSA_PKCS1_PADDING }));
	show("restricted verify sha256", () => verifies("sha256", {}, signed(null)));
	show("restricted verify salt 10", () =>
		verifies(null, { saltLength: 10 }, signed(null)),
	);
	show("restricted verify pkcs1", () =>
		verifies(null, { padding: RSA_PKCS1_PADDING }, signed(null)),
	);
	show("restricted Sign and Verify", () =>
		crypto
			.createVerify("sha384")
			.update(MESSAGE)
			.verify(publicKey, crypto.createSign("sha384").update(MESSAGE).sign(privateKey)),
	);

	const plain = generate({});
	show("unrestricted signs with the digest length", () =>
		crypto.verify(
			"sha256",
			MESSAGE,
			{ key: plain.publicKey, saltLength: 32 },
			crypto.sign(null, MESSAGE, plain.privateKey),
		),
	);
	show("unrestricted sha1", () =>
		crypto.verify(
			"sha1",
			MESSAGE,
			plain.publicKey,
			crypto.sign("sha1", MESSAGE, plain.privateKey),
		),
	);
	show("unrestricted pkcs1", () =>
		crypto.sign("sha256", MESSAGE, { key: plain.privateKey, padding: RSA_PKCS1_PADDING }),
	);

	show("publicEncrypt", () => crypto.publicEncrypt(publicKey, MESSAGE));
	show("privateDecrypt", () => crypto.privateDecrypt(privateKey, Buffer.alloc(128)));
	show("pkcs1 export", () => publicKey.export({ type: "pkcs1", format: "pem" }));
	show("jwk export", () => publicKey.export({ format: "jwk" }));
	show("pkcs1 encoding", () =>
		crypto.generateKeyPairSync("rsa-pss", {
			modulusLength: 1024,
			publicKeyEncoding: { type: "pkcs1", format: "pem" },
		}),
	);
	show("jwk encoding", () =>
		crypto.generateKeyPairSync("rsa-pss", {
			modulusLength: 1024,
			publicKeyEncoding: { format: "jwk" },
		}),
	);
	show("ec pkcs1 export", () =>
		crypto
			.generateKeyPairSync("ec", { namedCurve: "P-256" })
			.publicKey.export({ type: "pkcs1", format: "pem" }),
	);

	const fixed = crypto.createPrivateKey(RSA_PSS_PEM);
	const fixedPublic = crypto.createPublicKey(RSA_PSS_PEM);
	show("fixed key", () =>
		[fixed.asymmetricKeyType, json(fixed.asymmetricKeyDetails)].join(" "),
	);
	show(
		"fixed key exports Node's PKCS#8",
		() => fixed.export({ type: "pkcs8", format: "pem" }) === RSA_PSS_PEM,
	);
	show("verifies Node's signature", () =>
		crypto.verify(null, MESSAGE, fixedPublic, Buffer.from(RSA_PSS_SIGNATURE, "hex")),
	);
	for (const format of ["spki", "pkcs8"]) {
		const key = format === "spki" ? fixedPublic : fixed;
		await crypto.subtle
			.importKey(
				format,
				key.export({ type: format, format: "der" }),
				{ name: "RSA-PSS", hash: "SHA-256" },
				true,
				format === "spki" ? ["verify"] : ["sign"],
			)
			.then(
				() => console.log(`WebCrypto ${format}`, "imports"),
				(error) => console.log(`WebCrypto ${format}`, "rejects", error.name),
			);
	}
}

if (scenario === "signatures") {
	for (const hash of ["sha1", "sha224", "sha256", "sha384", "sha512"]) {
		show(`pkcs1 ${hash} 1024`, () => crypto.sign(hash, MESSAGE, privateKey));
		show(`pkcs1 ${hash} 1024 verifies`, () =>
			crypto.verify(hash, MESSAGE, publicKey, crypto.sign(hash, MESSAGE, privateKey)),
		);
	}
	show("pkcs1 sha1 2048", () => crypto.sign("RSA-SHA1", MESSAGE, largeKey));
	const signer = crypto.createSign("sha224");
	signer.update("maligator ");
	signer.update("rsa");
	show("Sign sha224", () => signer.sign(privateKey, "hex"));
	show("Verify sha1", () =>
		crypto
			.createVerify("sha1")
			.update(MESSAGE)
			.verify(publicKey, crypto.sign("sha1", MESSAGE, privateKey)),
	);
	const tampered = crypto.sign("sha1", MESSAGE, privateKey);
	tampered[5] ^= 1;
	show("pkcs1 tampered", () => crypto.verify("sha1", MESSAGE, publicKey, tampered));
	for (const [label, signature] of Object.entries(NODE_PSS_SIGNATURES)) {
		const hash = label.split(" ")[1];
		const key = crypto.createPublicKey(signingKey(label));
		const bytes = Buffer.from(signature, "hex");
		const verify = (saltLength) =>
			crypto.verify(
				hash,
				MESSAGE,
				{ key, padding: RSA_PKCS1_PSS_PADDING, saltLength },
				bytes,
			);
		show(`${label} auto`, () => verify(RSA_PSS_SALTLEN_AUTO));
		show(`${label} default`, () => verify(undefined));
		show(`${label} own salt`, () => verify(pssSalt(label)));
		show(`${label} digest salt`, () => verify(RSA_PSS_SALTLEN_DIGEST));
		show(`${label} salt 11`, () => verify(11));
	}
	show("pss salt too long", () =>
		crypto.sign("sha256", MESSAGE, {
			key: privateKey,
			padding: RSA_PKCS1_PSS_PADDING,
			saltLength: 95,
		}),
	);
	show(
		"pss longest salt",
		() =>
			crypto.sign("sha256", MESSAGE, {
				key: privateKey,
				padding: RSA_PKCS1_PSS_PADDING,
				saltLength: 94,
			}).length,
	);
}

if (scenario === "signing-labels")
	console.log([...Object.keys(NODE_PSS_SIGNATURES), "rsa-pss key"].join("\n"));

// Randomized PSS signatures, which the test verifies with Node.
if (scenario === "pss-signatures") {
	for (const label of Object.keys(NODE_PSS_SIGNATURES)) {
		const options = { key: signingKey(label), padding: RSA_PKCS1_PSS_PADDING };
		if (!label.endsWith("max")) options.saltLength = pssSalt(label);
		console.log(label, hex(crypto.sign(label.split(" ")[1], MESSAGE, options)));
	}
	console.log(
		"rsa-pss key",
		hex(crypto.sign(null, MESSAGE, crypto.createPrivateKey(RSA_PSS_PEM))),
	);
}

// Node verifies the "pss-signatures" lines Maligator printed, with the salt length each names.
if (scenario === "verify") {
	for (const line of process.env.NODE_CRYPTO_RSA_SIGNATURES.trim().split("\n")) {
		const label = line.slice(0, line.lastIndexOf(" "));
		if (label === "rsa-pss key") {
			const signature = Buffer.from(line.slice(label.length + 1), "hex");
			show(label, () =>
				crypto.verify(null, MESSAGE, crypto.createPublicKey(RSA_PSS_PEM), signature),
			);
			continue;
		}
		const key = crypto.createPublicKey(signingKey(label));
		const saltLength = label.endsWith("max")
			? key.asymmetricKeyDetails.modulusLength / 8 -
				2 -
				{ sha256: 32, sha512: 64 }[label.split(" ")[1]]
			: pssSalt(label);
		show(label, () =>
			crypto.verify(
				label.split(" ")[1],
				MESSAGE,
				{ key, padding: RSA_PKCS1_PSS_PADDING, saltLength },
				Buffer.from(line.slice(label.length + 1), "hex"),
			),
		);
	}
}

// WebCrypto signs through the same fallback: SHA-1, 1024-bit keys and PSS salts besides the digest length.
if (scenario === "web-signatures") {
	const { subtle } = crypto.webcrypto;
	const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
	const run = async (label, action) => {
		try {
			const value = await action();
			console.log(label, value instanceof ArrayBuffer ? hex(value) : value);
		} catch (error) {
			console.log(label, "rejects", error.name);
		}
	};
	for (const hash of ["SHA-1", "SHA-256", "SHA-512"]) {
		const algorithm = { name: "RSASSA-PKCS1-v1_5", hash };
		const key = await subtle.importKey("pkcs8", pkcs8, algorithm, false, ["sign"]);
		await run(`RSASSA ${hash}`, () => subtle.sign(algorithm, key, MESSAGE));
	}
	for (const [label, signature] of Object.entries(NODE_PSS_SIGNATURES)) {
		const hash = `SHA-${label.split(" ")[1].slice(3)}`;
		if (label.endsWith("max") || hash === "SHA-224") continue;
		const algorithm = { name: "RSA-PSS", hash };
		const own = signingKey(label);
		const key = await subtle.importKey(
			"spki",
			crypto.createPublicKey(own).export({ type: "spki", format: "der" }),
			algorithm,
			false,
			["verify"],
		);
		const saltLength = label.endsWith("digest")
			? Number(hash.slice(4)) / 8
			: pssSalt(label);
		const bytes = Buffer.from(signature, "hex");
		await run(`RSA-PSS ${label}`, () =>
			subtle.verify({ name: "RSA-PSS", saltLength }, key, bytes, MESSAGE),
		);
		await run(`RSA-PSS ${label} salt ${saltLength + 1}`, () =>
			subtle.verify({ name: "RSA-PSS", saltLength: saltLength + 1 }, key, bytes, MESSAGE),
		);
		const signer = await subtle.importKey(
			"pkcs8",
			own.export({ type: "pkcs8", format: "der" }),
			algorithm,
			false,
			["sign"],
		);
		await run(`RSA-PSS ${label} round trip`, async () =>
			subtle.verify(
				{ name: "RSA-PSS", saltLength },
				key,
				await subtle.sign({ name: "RSA-PSS", saltLength }, signer, MESSAGE),
				MESSAGE,
			),
		);
	}
}
