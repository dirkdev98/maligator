import crypto from "node:crypto";
import { readFileSync } from "node:fs";
const fixture = (name) => readFileSync(`tests/fixtures/tls/${name}.pem`, "utf8");
const RSA_CERTIFICATE = fixture("localhost-server-cert");
const RSA_KEY = fixture("localhost-server-key");
const EC_CERTIFICATE = fixture("forged-name-cert");
const EC_KEY = fixture("forged-name-key");
const MESSAGE = Buffer.from("fictional token payload");
function show(label, run) {
	try {
		console.log(label, run());
	} catch (error) {
		console.log(label, "throws", error.name, error.code, error.message);
	}
}
const describeKey = (key) => {
	const { modulusLength, publicExponent, namedCurve } = key.asymmetricKeyDetails;
	return `${key.type} ${key.asymmetricKeyType} ${modulusLength ?? namedCurve} ${publicExponent ?? ""}`;
};

for (const [name, certificate, privateKey] of [
	["rsa", RSA_CERTIFICATE, RSA_KEY],
	["ec", EC_CERTIFICATE, EC_KEY],
]) {
	const fromCertificate = new crypto.X509Certificate(certificate).publicKey;
	show(`${name} createPublicKey(pem)`, () =>
		describeKey(crypto.createPublicKey(certificate)),
	);
	show(`${name} createPublicKey(buffer)`, () =>
		describeKey(crypto.createPublicKey(Buffer.from(certificate))),
	);
	show(`${name} createPublicKey({ key, format })`, () =>
		describeKey(crypto.createPublicKey({ key: certificate, format: "pem" })),
	);
	show(`${name} same key as X509Certificate`, () =>
		crypto.createPublicKey(certificate).equals(fromCertificate),
	);
	show(
		`${name} spki export`,
		() =>
			crypto.createPublicKey(certificate).export({ type: "spki", format: "pem" }) ===
			fromCertificate.export({ type: "spki", format: "pem" }),
	);
	const signature = crypto.sign("sha256", MESSAGE, privateKey);
	show(`${name} crypto.verify`, () =>
		crypto.verify("sha256", MESSAGE, certificate, signature),
	);
	show(`${name} createVerify`, () =>
		crypto.createVerify("sha256").update(MESSAGE).verify(certificate, signature),
	);
	show(`${name} createPrivateKey`, () => crypto.createPrivateKey(certificate));
	show(`${name} sign with certificate`, () =>
		crypto.sign("sha256", MESSAGE, certificate),
	);
}
show("rsa publicEncrypt", () =>
	crypto
		.privateDecrypt(RSA_KEY, crypto.publicEncrypt(RSA_CERTIFICATE, MESSAGE))
		.toString(),
);
show("certificate behind a comment", () =>
	describeKey(crypto.createPublicKey(`fictional preamble\n${RSA_CERTIFICATE}`)),
);
