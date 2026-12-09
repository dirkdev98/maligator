import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { createSecureContext } from "node:tls";
const scenario = process.env.NODE_CRYPTO_KEY_ENCRYPTION_CASE;
const PASSPHRASE = "fictional passphrase";

// Fixed fictional keys, generated and encrypted once with Node.
const RSA_PKCS8 = `-----BEGIN PRIVATE KEY-----
MIICdwIBADANBgkqhkiG9w0BAQEFAASCAmEwggJdAgEAAoGBAPEtDb6LxlZMfOUT
IjXLdt3EyMwBZAvuPdoEVPRsNrnuzffFXwflt5qYJhHkqwWYL/uOczGw6OaqXCP1
/W0/SkbGxAOphin5pZR4lLP/MFZx94zlTl28wf4AO61Pu2zwBgFRYDx54s0VQ6YA
/Ir/irjIkeKk0/PFJsTCElSA37BvAgMBAAECgYEAgZOOPeEFJ9qig8Ua7UIq1A3l
QE5C/XH8A0Wui0AUyyL1wHhnjWurkMDMO3LbO/8/UG2BkKIXD89Z/+wrQ+XsNj2P
HMOYMnFYHgQFJGvI2E+XlbnRolCBjqZz/yS9bwQRsOZw8ls2u2nFto+NOC7j5kWD
AT0Ukl4ZvU+3XMF9jnECQQD8ApKyvQY75hIK6Pbj0aZaSv30BDfyJyGY86E0R1GN
cCe7itZ423tw0Krrtqgg423nFY8tVzdNubsp4sZagoC5AkEA9P6Ro7pyHN7i2v7b
zaWS+JuwSCtBJi1fwFyTIPe2FQpySv/5yDlQMvxJxs34ILR5AGemkx+mOKbr/j5X
Br4WZwJAH3xCz8oGCV3JS0un7Pa4jfdomyAbzUlOTUnDDkEK01z72daSzS6+0W2A
rUp43wMLLB/pb4TCCBf4ZldK6Ov9IQJAH+joX0LxigEd2xhG2MowEmF03HGF0ssm
JY/pOeoJtUPfDxW4GvQcFgf2NAavwtK+z+awM4lzxP04z6ye+SnZEQJBAPg4PiNS
mU8b7Z5Cplp99gQXV/l12GPrlbpz4tCj/6zmzqy4MW+QXbupmz1gf8W0omPq6Qs8
EGUekRFTvQn1P3Q=
-----END PRIVATE KEY-----
`;
const EC_PKCS8 = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgAxCw/Qqxt4Mwj6uR
FTLNI3WDmjewMC7+QV4EUBwy/tmhRANCAATqQBcii2WR1TR71N1NL43Z36UT7Y+u
wLfkXbKhPCptB3H7krt9Ni9xG05nGATVpCj+Qd9m6+055WXoZxNS+nKc
-----END PRIVATE KEY-----
`;
const ED25519_PKCS8 = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIGtQJJI6d978TJtXlRpWS41IOkJ1nkwmhiBXFk3TBBYq
-----END PRIVATE KEY-----
`;
const RSA_AES256_LEGACY = `-----BEGIN RSA PRIVATE KEY-----
Proc-Type: 4,ENCRYPTED
DEK-Info: AES-256-CBC,399B829EE16AC228B6D0741038D09464

dr/Tt2Yigugx3WgdHLmRl1BlcKQJYKrDcgak/VtYnWAPbgh/IREMogiOWj+sM5fb
8vwp9HMY2ileks++wt8TBPj82H+SVLaDpS0Cnkgz8QL2IWMIbd+JrRFc0OEQDamv
Jh8YqWtHEjUMmbhCNzo5GfGaAgMsAQNTUnUnm/bRT7wugPs395nnj9JuPxChGlRN
cI4E8VNDN+mb9+kYIjUcCMP1HVjCVkR07fKjbp0+se87awaac0N8klK1F0uA3Ldf
QL8U2CVyW4W31t1IiZdB6gCFRHd1FRxKRvNvLihK30qmzA0KlNgZajlOY0JS0mxb
wavKTl3M4fn1Rr5xnSXoZfCBWXi5uo2QpSDDxrukJJOfQpynnGVwU43uY2dK++H4
vz+zl+m8DWgRfPKOCrTZ09q/Ttc9fXAjbj9yvCEAq8za9feEmshg9PFxi3Au8OPV
jJnntkySCyR3aavZvAn0xYF1DErcYorEggDesZphVhM+nWPXU18870czPhpnXKhz
dnYeto1XWpN+OKaIq6WdyjcYyUeRq0sYxvqh6Bz5r1LYV/p8nkeXYkl9IvXjfiS+
FeYTT8FTNuEfQL7NO39Z1E5bXA5YCZLvUJky6X/VWsAUcZJGm3dn234zOw4J2HVm
EXb8ndfWAU5pugim2c3Y/281JLcv+IzDRvR2bOjw0UrG2QbiWsBLok/bRlSXGY9W
7Z8DAM3pHvpu6T4/npiruR6zXux0USu8PMWFHZsm/A9HbTl/QwCg/ebtWhjSEbf4
zs3PMb4m9X+qoR8q14/U2GmvfT2L86Oc6xBz5AS+Ii2DuQYoPgmBpCDTnO/fKStV
-----END RSA PRIVATE KEY-----
`;
const RSA_3DES_LEGACY = `-----BEGIN RSA PRIVATE KEY-----
Proc-Type: 4,ENCRYPTED
DEK-Info: DES-EDE3-CBC,E68CF66C500E84F2

iyLW0L9+yYn72ez65cjM+ajxKaUbHNULyVStxJyMsf7WM5j5hldIXTyDzXvXTNyS
s5HUuKEXGf30ArpGWSPxU7P34AW75/BkD53E0VhxKPxP+ujewuLqYjr/NoAlHg3x
7DNuwYvMyKO1m46aEeXiv2c9lOXI79rdCESvSLlGkOikrhgA/LYztATAsgP3t13k
9VE/PlTHPx/GeOH3CSyS/2W0SWTWtwM/1vzXQGqjUKSh+0nzdPPNElG8ri8z1kP5
CSHRTAr82HukVzIaSlRkZkX51sZfIgSMk+U09YoOff0NEqjE7Twgm07lfJVOUoOn
iT19tdpFqJrFoLFOp70Olr6oP6nAXnxT02S0Xv8/PtNLaItY0ilGGHIu5+lYKX70
HT112Tf74ccVaGQ3pgAsPiusfCBUls7AO9hjS0colEBn3PPStQnVtEcHCykooE+E
h7/X+M1Wkpuo60Y/4ciaFMf3SopLoHHvjadlfh9g3vAGmqfMY2fdvmcyvIOxzn+3
w6l6O8ZV0j6Oea/6chADlt3cEAtlWR7gtyZN23QlMBgVWY8vxLWroUxcE1Tj9maO
sBweXI0o7Cp+1xUagQtb4HfuOJcn3TbSOBFtm0ZVTDCM7HmK0xix0XHwLEa9nFFN
Q1eyQ76f25mrBYnr+VVbObnLF/39DqU1AoTxCuzp/4ElHxZtQs63BcFeIEUEj2kl
LctAiB1cB7QgTqCuxwPIJmXV0l2XYkgYQkpHVFpcVpsvVZYkg1Lk1P7eSxFDzse4
dUOWX9gBAXW3fQlCJpzJrJQwTnBijnRra34dWfvzVxREYHbhWyMqkw==
-----END RSA PRIVATE KEY-----
`;
const EC_AES128_LEGACY = `-----BEGIN EC PRIVATE KEY-----
Proc-Type: 4,ENCRYPTED
DEK-Info: AES-128-CBC,3D146B1EF6347F44F05A64350F34E5D1

1XVFo2IgiB2Ywu48ar7w1BymNUX5D2f4H/KY0Hi1zCNb7+TiHef6smG61qaciLY5
c/FtBYljtefrhKy1PAkZeHBbIRNQ0h6YNS8LThGfRjwegmUihv2l5fqOTMFq7D4s
ASdDULYmHnEpXKtZqEYSqK7i+GOILc+xoK/4Lvpr7ZE=
-----END EC PRIVATE KEY-----
`;
const EC_AES192_LEGACY = `-----BEGIN EC PRIVATE KEY-----
Proc-Type: 4,ENCRYPTED
DEK-Info: AES-192-CBC,3B121D69D39725F3110BEC04CBFC51B3

w2CBHM3YlqfPBQnr6OlYkJr9caWSSvK3qQrC5AwLXqXJM+nN/8WwSFxWNmyWeKi6
9CtW4QG+56kp/a0W5mkRXNKzbS9wZIOhl7t6sviOGM+yWMkoDq/J2VITnh9nhdQa
sOgempQ7MxuYH/YhQs5GbmD10NyhBsXM8YmlArKPOOA=
-----END EC PRIVATE KEY-----
`;
const EC_3DES_PKCS8 = `-----BEGIN ENCRYPTED PRIVATE KEY-----
MIHrMFYGCSqGSIb3DQEFDTBJMDEGCSqGSIb3DQEFDDAkBBCK72/ASZYuW9I/BMz6
2GN4AgIIADAMBggqhkiG9w0CCQUAMBQGCCqGSIb3DQMHBAhifAoqZRFL2QSBkAae
UcoEaRSF5oHSk6YNtOECrLQ/41yL/Exbz19y9888Fs5JnHO4/3Gz1l+1EG68eWiK
by9dnDopXs7kDWzgAD8tq+q26j6o15o8XBaevcnZ/xenijp9OR0px8rWlAM3eRHe
xWN1U1NzRnE/oEPtqvjgK4dL+/NvzItGGcwAw5MS+pgjhNTV1NsOLE+eEfy13g==
-----END ENCRYPTED PRIVATE KEY-----
`;
const ED25519_AES192_PKCS8 = `-----BEGIN ENCRYPTED PRIVATE KEY-----
MIGjMF8GCSqGSIb3DQEFDTBSMDEGCSqGSIb3DQEFDDAkBBAWu2eOZE6uS5K5n8cp
dQXTAgIIADAMBggqhkiG9w0CCQUAMB0GCWCGSAFlAwQBFgQQh49dh0XxwudJI4v0
2Z/o1QRA1kTzwOHW36eY8+CHjjOI2nUY/r+Euj5UPd+P3BQHaKP6vFKafMWG7Jr+
MmgYIJchkv08bgeNzR4O7gZzgv1Ilg==
-----END ENCRYPTED PRIVATE KEY-----
`;

function show(label, run) {
	try {
		console.log(label, run());
	} catch (error) {
		console.log(label, "throws", error.name, error.code, error.message);
	}
}
const fingerprint = (key) =>
	crypto
		.createHash("sha256")
		.update(key.export({ type: "pkcs8", format: "der" }))
		.digest("hex")
		.slice(0, 16);

// A DER tree with OCTET STRING contents (salts, IVs and ciphertext) reduced to their lengths.
function shape(bytes, offset = 0, end = bytes.length) {
	const parts = [];
	while (offset < end) {
		const tag = bytes[offset++];
		let length = bytes[offset++];
		if (length & 0x80) {
			const count = length & 0x7f;
			length = 0;
			for (let i = 0; i < count; i++) length = length * 256 + bytes[offset++];
		}
		if (tag === 0x30) parts.push(`SEQ(${shape(bytes, offset, offset + length)})`);
		else if (tag === 0x04) parts.push(`OCTETS[${length}]`);
		else
			parts.push(
				`${tag.toString(16)}:${Buffer.from(bytes.subarray(offset, offset + length)).toString("hex")}`,
			);
		offset += length;
	}
	return parts.join(" ");
}
const der = (pem) =>
	Buffer.from(
		pem
			.split("\n")
			.filter((line) => line && !line.startsWith("-----") && !line.includes(":"))
			.join(""),
		"base64",
	);
// A PEM's labels and headers with the random IV reduced to its length.
const pemShape = (pem) =>
	pem
		.trim()
		.split("\n")
		.filter((line) => line.startsWith("-----") || line.includes(":"))
		.map((line) => line.replace(/,([0-9A-F]+)$/, (_, iv) => `,<${iv.length} hex digits>`))
		.join(" | ");

const KEYS = {
	rsa: crypto.createPrivateKey(RSA_PKCS8),
	ec: crypto.createPrivateKey(EC_PKCS8),
	ed25519: crypto.createPrivateKey(ED25519_PKCS8),
};
const CIPHERS = [
	"aes-128-cbc",
	"aes-192-cbc",
	"aes-256-cbc",
	"des-ede3-cbc",
	"AES256",
	"des3",
];

if (scenario === "import") {
	for (const [label, pem, original] of [
		["rsa aes-256-cbc pkcs1", RSA_AES256_LEGACY, KEYS.rsa],
		["rsa des-ede3-cbc pkcs1", RSA_3DES_LEGACY, KEYS.rsa],
		["ec aes-128-cbc sec1", EC_AES128_LEGACY, KEYS.ec],
		["ec aes-192-cbc sec1", EC_AES192_LEGACY, KEYS.ec],
		["ec des-ede3-cbc pkcs8", EC_3DES_PKCS8, KEYS.ec],
		["ed25519 aes-192-cbc pkcs8", ED25519_AES192_PKCS8, KEYS.ed25519],
	]) {
		show(
			`${label} string passphrase`,
			() =>
				fingerprint(crypto.createPrivateKey({ key: pem, passphrase: PASSPHRASE })) ===
				fingerprint(original),
		);
		show(
			`${label} buffer passphrase`,
			() =>
				fingerprint(
					crypto.createPrivateKey({
						key: Buffer.from(pem),
						passphrase: Buffer.from(PASSPHRASE),
					}),
				) === fingerprint(original),
		);
		show(`${label} public key`, () =>
			crypto
				.createPublicKey({ key: pem, passphrase: PASSPHRASE })
				.equals(crypto.createPublicKey(original)),
		);
		show(`${label} without passphrase`, () => crypto.createPrivateKey(pem));
		show(`${label} wrong passphrase`, () =>
			crypto.createPrivateKey({ key: pem, passphrase: "fictional mistake" }),
		);
		show(`${label} signs`, () => {
			const signature = crypto.sign(
				original.asymmetricKeyType === "ed25519" ? null : "sha256",
				Buffer.from("fictional message"),
				{ key: pem, passphrase: PASSPHRASE },
			);
			return crypto.verify(
				original.asymmetricKeyType === "ed25519" ? null : "sha256",
				Buffer.from("fictional message"),
				crypto.createPublicKey(original),
				signature,
			);
		});
	}
	for (const [label, pem] of [
		["unknown DEK-Info cipher", RSA_AES256_LEGACY.replace("AES-256-CBC", "AES-999-CBC")],
		[
			"lower-case DEK-Info cipher",
			RSA_AES256_LEGACY.replace("AES-256-CBC", "aes-256-cbc"),
		],
		[
			"Proc-Type without ENCRYPTED",
			RSA_AES256_LEGACY.replace("4,ENCRYPTED", "4,MIC-ONLY"),
		],
		["missing DEK-Info", RSA_AES256_LEGACY.replace(/DEK-Info: [^\n]*\n/, "")],
	]) {
		show(
			label,
			() =>
				fingerprint(crypto.createPrivateKey({ key: pem, passphrase: PASSPHRASE })) ===
				fingerprint(KEYS.rsa),
		);
	}
} else if (scenario === "export") {
	for (const [name, key] of Object.entries(KEYS)) {
		const encodings = [
			["pkcs8", "pem"],
			["pkcs8", "der"],
		];
		if (name === "rsa") encodings.push(["pkcs1", "pem"]);
		if (name === "ec") encodings.push(["sec1", "pem"]);
		for (const [type, format] of encodings) {
			for (const cipher of CIPHERS) {
				const label = `${name} ${type} ${format} ${cipher}`;
				show(label, () => {
					const encrypted = key.export({ type, format, cipher, passphrase: PASSPHRASE });
					const imported = crypto.createPrivateKey(
						format === "der"
							? { key: encrypted, format, type, passphrase: PASSPHRASE }
							: { key: encrypted, passphrase: PASSPHRASE },
					);
					const layout =
						format === "der"
							? shape(encrypted)
							: type === "pkcs8"
								? `${pemShape(encrypted)} | ${shape(der(encrypted))}`
								: `${pemShape(encrypted)} | ${der(encrypted).length} encrypted bytes`;
					return `${layout} round trip ${fingerprint(imported) === fingerprint(key)}`;
				});
			}
		}
	}
	show(
		"buffer passphrase",
		() =>
			fingerprint(
				crypto.createPrivateKey({
					key: KEYS.ec.export({
						type: "pkcs8",
						format: "pem",
						cipher: "aes-128-cbc",
						passphrase: Buffer.from("fictional"),
					}),
					passphrase: "fictional",
				}),
			) === fingerprint(KEYS.ec),
	);
	show(
		"hex passphrase",
		() =>
			fingerprint(
				crypto.createPrivateKey({
					key: KEYS.ec.export({
						type: "sec1",
						format: "pem",
						cipher: "aes-128-cbc",
						passphrase: "6869",
						encoding: "hex",
					}),
					passphrase: "hi",
				}),
			) === fingerprint(KEYS.ec),
	);
	show(
		"empty passphrase",
		() =>
			fingerprint(
				crypto.createPrivateKey({
					key: KEYS.rsa.export({
						type: "pkcs1",
						format: "pem",
						cipher: "aes-128-cbc",
						passphrase: "",
					}),
					passphrase: "",
				}),
			) === fingerprint(KEYS.rsa),
	);
	show(
		"public key ignores cipher",
		() =>
			crypto
				.createPublicKey(KEYS.ec)
				.export({
					type: "spki",
					format: "pem",
					cipher: "aes-128-cbc",
					passphrase: PASSPHRASE,
				})
				.split("\n")[0],
	);
	show(
		"cipher null",
		() => KEYS.ec.export({ type: "pkcs8", format: "pem", cipher: null }).split("\n")[0],
	);
} else if (scenario === "generate") {
	const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
		namedCurve: "P-256",
		publicKeyEncoding: { type: "spki", format: "pem", cipher: "ignored" },
		privateKeyEncoding: {
			type: "sec1",
			format: "pem",
			cipher: "aes-256-cbc",
			passphrase: PASSPHRASE,
		},
	});
	console.log("sync", pemShape(privateKey));
	const signature = crypto.sign("sha256", Buffer.from("fictional message"), {
		key: privateKey,
		passphrase: PASSPHRASE,
	});
	console.log(
		"sync verifies",
		crypto.verify("sha256", Buffer.from("fictional message"), publicKey, signature),
	);
	await new Promise((resolve, reject) =>
		crypto.generateKeyPair(
			"ed25519",
			{
				privateKeyEncoding: {
					type: "pkcs8",
					format: "der",
					cipher: "aes-128-cbc",
					passphrase: Buffer.from(PASSPHRASE),
				},
			},
			(error, publicKey, privateKey) => {
				if (error) return reject(error);
				console.log("async", shape(privateKey));
				const key = {
					key: privateKey,
					format: "der",
					type: "pkcs8",
					passphrase: PASSPHRASE,
				};
				const signature = crypto.sign(null, Buffer.from("fictional message"), key);
				console.log(
					"async verifies",
					crypto.verify(null, Buffer.from("fictional message"), publicKey, signature),
				);
				resolve();
			},
		),
	);
} else if (scenario === "errors") {
	const rsaPublic = crypto.createPublicKey(KEYS.rsa);
	for (const options of [
		{ type: "pkcs8", format: "pem", cipher: "aes-256-cbc" },
		{ type: "pkcs8", format: "pem", passphrase: "x" },
		{ type: "pkcs8", format: "pem", cipher: null, passphrase: "x" },
		{ type: "pkcs8", format: "pem", cipher: "fictional-cipher", passphrase: "x" },
		{ type: "pkcs8", format: "pem", cipher: "", passphrase: "x" },
		{ type: "pkcs1", format: "der", cipher: "aes-256-cbc", passphrase: "x" },
		{ type: "pkcs1", format: "der", cipher: "fictional-cipher", passphrase: "x" },
		{ type: "pkcs8", format: "pem", cipher: 42, passphrase: "x" },
		{ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: 42 },
		{ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: null },
		{ type: "pkcs8", format: "pem", cipher: "fictional-cipher", passphrase: 42 },
		{ format: "jwk", passphrase: "x" },
		{ format: "jwk", cipher: null },
	]) {
		show(`rsa ${JSON.stringify(options)}`, () => {
			const result = KEYS.rsa.export(options);
			return typeof result === "string"
				? result.split("\n")[0]
				: Object.keys(result).join(",");
		});
	}
	show("ec sec1 der", () =>
		KEYS.ec.export({
			type: "sec1",
			format: "der",
			cipher: "aes-128-cbc",
			passphrase: "x",
		}),
	);
	show("public jwk", () =>
		Object.keys(rsaPublic.export({ format: "jwk", passphrase: "x" })).join(","),
	);
	for (const privateKeyEncoding of [
		{ type: "pkcs8", format: "pem", cipher: "aes-256-cbc" },
		{ type: "pkcs8", format: "pem", passphrase: "x" },
		{ type: "pkcs8", format: "pem", cipher: 42, passphrase: "x" },
		{ type: "pkcs8", format: "pem", cipher: "fictional-cipher", passphrase: "x" },
		{ type: "sec1", format: "der", cipher: "aes-256-cbc", passphrase: "x" },
	]) {
		show(
			`generate ${JSON.stringify(privateKeyEncoding)}`,
			() =>
				crypto
					.generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding })
					.privateKey.split("\n")[0],
		);
	}
} else if (scenario === "tls") {
	const fixture = (name) => readFileSync(`tests/fixtures/tls/${name}.pem`, "utf8");
	const key = crypto.createPrivateKey(fixture("localhost-server-key"));
	for (const cipher of ["aes-256-cbc", "des-ede3-cbc"]) {
		const type = key.asymmetricKeyType === "rsa" ? "pkcs1" : "sec1";
		const encrypted = key.export({ type, format: "pem", cipher, passphrase: PASSPHRASE });
		show(
			`secure context ${cipher}`,
			() =>
				typeof createSecureContext({
					key: encrypted,
					cert: fixture("localhost-server-cert"),
					passphrase: PASSPHRASE,
				}).context,
		);
	}
} else if (scenario === "interop-export") {
	// Keys this runtime encrypts, for Node to decrypt.
	for (const [name, key] of Object.entries(KEYS)) {
		const encodings = [["pkcs8", "pem"]];
		if (name === "rsa") encodings.push(["pkcs1", "pem"]);
		if (name === "ec") encodings.push(["sec1", "pem"]);
		for (const [type, format] of encodings)
			for (const cipher of CIPHERS)
				console.log(
					JSON.stringify([
						`${name} ${type} ${cipher}`,
						fingerprint(key),
						key.export({ type, format, cipher, passphrase: PASSPHRASE }),
					]),
				);
	}
	const der = KEYS.ec.export({
		type: "pkcs8",
		format: "der",
		cipher: "aes-256-cbc",
		passphrase: PASSPHRASE,
	});
	console.log(
		JSON.stringify(["ec pkcs8 der", fingerprint(KEYS.ec), der.toString("base64")]),
	);
} else if (scenario === "interop-import") {
	for (const line of process.env.NODE_CRYPTO_ENCRYPTED_KEYS.trim().split("\n")) {
		const [label, , encoded] = JSON.parse(line);
		const key = label.endsWith(" der")
			? {
					key: Buffer.from(encoded, "base64"),
					format: "der",
					type: "pkcs8",
					passphrase: PASSPHRASE,
				}
			: { key: encoded, passphrase: PASSPHRASE };
		console.log(label, fingerprint(crypto.createPrivateKey(key)));
	}
} else throw new Error(`Unknown case: ${scenario}`);
