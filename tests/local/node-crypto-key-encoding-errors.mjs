// KeyObject.export, KeyObject.equals and generateKeyPair encoding options rejected the way Node rejects them.
import crypto from "node:crypto";

const show = (name, fn) => {
	try {
		console.log(`${name}: ${fn()}`);
	} catch (error) {
		console.log(`${name}: ${String(error)} ${error.code ?? ""}`);
	}
};
const secret = crypto.createSecretKey(Buffer.from("abcdefgh"));
const ec = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
const ed25519 = crypto.generateKeyPairSync("ed25519");

show("equals a plain object", () => secret.equals({}));
show("equals nothing", () => secret.equals());
show("equals a string", () => ec.publicKey.equals("x"));
show("equals another key type", () => secret.equals(ec.publicKey));
show("equals the other half", () => ec.publicKey.equals(ec.privateKey));

show("secret format jwkx", () => secret.export({ format: "jwkx" }));
show("secret format pem", () => secret.export({ format: "pem" }));
show("secret format number", () => secret.export({ format: 1 }));
show("secret options number", () => secret.export(1));
show("secret options null", () => secret.export(null));
show("private format xyz", () => ec.privateKey.export({ format: "xyz", type: "pkcs8" }));
show("private format missing", () => ec.privateKey.export({ type: "pkcs8" }));
show("public format number", () => ec.publicKey.export({ format: 1, type: "spki" }));
show("private type pkcs9", () => ec.privateKey.export({ format: "pem", type: "pkcs9" }));
show("private type missing", () => ec.privateKey.export({ format: "pem" }));
show("public type missing", () => ec.publicKey.export({ format: "der" }));
show("public type number", () => ec.publicKey.export({ format: "pem", type: 1 }));
show("public type pkcs8", () => ec.publicKey.export({ format: "pem", type: "pkcs8" }));
show("public type sec1", () => ec.publicKey.export({ format: "pem", type: "sec1" }));
show("private type spki", () => ec.privateKey.export({ format: "pem", type: "spki" }));
show("ec private pkcs1", () => ec.privateKey.export({ format: "der", type: "pkcs1" }));
show("ec public pkcs1", () => ec.publicKey.export({ format: "der", type: "pkcs1" }));
show("rsa private sec1", () => rsa.privateKey.export({ format: "pem", type: "sec1" }));
show("ed25519 private sec1", () =>
	ed25519.privateKey.export({ format: "der", type: "sec1" }),
);
show(
	"rsa public pkcs1",
	() => rsa.publicKey.export({ format: "pem", type: "pkcs1" }).split("\n")[0],
);
show(
	"ec private sec1",
	() => ec.privateKey.export({ format: "pem", type: "sec1" }).split("\n")[0],
);
show(
	"jwk ignores type",
	() => ec.privateKey.export({ format: "jwk", type: "pkcs9" }).kty,
);
show("jwk with a passphrase", () =>
	ec.privateKey.export({ format: "jwk", passphrase: "x" }),
);
show("private options missing", () => ec.privateKey.export());
show("private options null", () => ec.privateKey.export(null));

const generate = (type, options) => () => {
	const pair = crypto.generateKeyPairSync(type, options);
	return `${typeof pair.publicKey} ${typeof pair.privateKey}`;
};
show(
	"keygen public format xyz",
	generate("ed25519", { publicKeyEncoding: { format: "xyz", type: "spki" } }),
);
show(
	"keygen private format number",
	generate("ed25519", { privateKeyEncoding: { format: 1, type: "pkcs8" } }),
);
show(
	"keygen public type pkcs9",
	generate("ed25519", { publicKeyEncoding: { format: "pem", type: "pkcs9" } }),
);
show(
	"keygen private type spki",
	generate("ec", {
		namedCurve: "P-256",
		privateKeyEncoding: { format: "pem", type: "spki" },
	}),
);
show(
	"keygen ed25519 private sec1",
	generate("ed25519", { privateKeyEncoding: { format: "pem", type: "sec1" } }),
);
show(
	"keygen ec public pkcs1",
	generate("ec", {
		namedCurve: "P-256",
		publicKeyEncoding: { format: "pem", type: "pkcs1" },
	}),
);
show(
	"keygen ec private sec1",
	generate("ec", {
		namedCurve: "P-256",
		privateKeyEncoding: { format: "pem", type: "sec1" },
	}),
);

const jwk = rsa.publicKey.export({ format: "jwk" });
show("createPublicKey jwk", () =>
	crypto.createPublicKey({ key: jwk, format: "jwk" }).equals(rsa.publicKey),
);
show("createPublicKey bare jwk", () => crypto.createPublicKey(jwk, "jwk"));
show("createPublicKey number", () => crypto.createPublicKey(1));
show("createPublicKey nothing", () => crypto.createPublicKey());
show("createPublicKey empty object", () => crypto.createPublicKey({}));
show("createPublicKey key number", () => crypto.createPublicKey({ key: 1 }));
show("createPublicKey jwk key string", () =>
	crypto.createPublicKey({ key: "x", format: "jwk" }),
);
show("createPublicKey der without type", () =>
	crypto.createPublicKey({ key: Buffer.alloc(1), format: "der" }),
);
show("createPublicKey format xyz", () =>
	crypto.createPublicKey({ key: "x", format: "xyz" }),
);
show("createPrivateKey number", () => crypto.createPrivateKey(1));
show("createPrivateKey empty object", () => crypto.createPrivateKey({}));
show("createPrivateKey key null", () => crypto.createPrivateKey({ key: null }));
show("createPrivateKey KeyObject", () => crypto.createPrivateKey(ec.privateKey));
