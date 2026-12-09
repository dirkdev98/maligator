// The digests beyond MD5, SHA-1 and SHA-2 (SHA-512/t, SHA-3, SHAKE, Keccak, RIPEMD-160,
// BLAKE2, SM3, MD5-SHA1) through createHash, createHmac, crypto.hash and the KDFs, plus the
// XOF output lengths and Node's errors for unknown digests.
import crypto from "node:crypto";

const INPUT = "The fictional ledger of Wobbleton, entry 42";
const SHORT_KEY = "fictional key";
const LONG_KEY = Buffer.alloc(200, 0x5a);
// OpenSSL lists its KMAC digests too; this host has no KMAC.
const names = crypto.getHashes().filter((name) => !name.includes("kmac"));
const isXof = (name) => name.toLowerCase().includes("shake");

function attempt(label, run) {
	try {
		console.log(label, run());
	} catch (error) {
		console.log(label, error.name, error.code, error.message);
	}
}

console.log("getHashes", names.join(","));

for (const name of names) {
	const hash = crypto.createHash(name, isXof(name) ? { outputLength: 24 } : undefined);
	hash.update(INPUT.slice(0, 10));
	hash.update(Buffer.from(INPUT.slice(10)));
	const oneShot = crypto.hash(name, INPUT, isXof(name) ? { outputLength: 24 } : "hex");
	console.log("hash", name, hash.digest("hex"), oneShot);
}

for (const name of names.filter((name) => !isXof(name))) {
	const short = crypto.createHmac(name, SHORT_KEY).update(INPUT).digest("base64");
	const long = crypto.createHmac(name, LONG_KEY).update(INPUT).digest("hex");
	console.log("hmac", name, short, long);
}

for (const name of ["shake128", "shake256"]) {
	for (const outputLength of [0, 1, 16, 32, 100, 300]) {
		console.log(
			"xof",
			name,
			outputLength,
			crypto.createHash(name, { outputLength }).update(INPUT).digest("hex"),
		);
	}
	const hash = crypto.createHash(name, { outputLength: 4 }).update(INPUT);
	console.log(
		"xof copy",
		name,
		hash.copy().digest("hex"),
		hash.copy({ outputLength: 70 }).digest("hex"),
		hash.digest("hex"),
	);
	console.log(
		"xof one-shot",
		name,
		crypto.hash(name, Buffer.from(INPUT), {
			outputLength: 90,
			outputEncoding: "base64url",
		}),
	);
	const stream = crypto.createHash(name, { outputLength: 80 });
	stream.end(INPUT);
	console.log("xof stream", name, stream.read().toString("hex"));
	attempt("xof digest twice", () => stream.digest("hex"));
}

console.log(
	"pbkdf2",
	crypto.pbkdf2Sync("fictional", "salt", 3, 40, "sha3-256").toString("hex"),
);
console.log(
	"pbkdf2",
	crypto.pbkdf2Sync("fictional", "salt", 2, 70, "blake2b512").toString("hex"),
);
console.log(
	"hkdf",
	Buffer.from(crypto.hkdfSync("sm3", "fictional", "salt", "info", 48)).toString("hex"),
);
console.log(
	"hkdf",
	Buffer.from(
		crypto.hkdfSync("RSA-SHA512/256", "fictional", "salt", "info", 20),
	).toString("hex"),
);

attempt("createHash unknown", () => crypto.createHash("sha4-256"));
attempt("createHash number", () => crypto.createHash(256));
attempt("createHash length on sha256", () =>
	crypto.createHash("sha256", { outputLength: 5 }),
);
attempt("createHash digest length on sha256", () =>
	crypto.createHash("sha256", { outputLength: 32 }).update(INPUT).digest("hex"),
);
attempt("createHash negative length", () =>
	crypto.createHash("shake128", { outputLength: -1 }),
);
attempt("createHash fractional length", () =>
	crypto.createHash("shake128", { outputLength: 1.5 }),
);
attempt("createHash string length", () =>
	crypto.createHash("shake128", { outputLength: "5" }),
);
attempt("createHash huge length", () =>
	crypto.createHash("shake128", { outputLength: 2 ** 32 }),
);
attempt("createHash unknown, bad length", () =>
	crypto.createHash("sha4-256", { outputLength: "5" }),
);
attempt("copy length on sha3", () =>
	crypto.createHash("sha3-256").copy({ outputLength: 5 }),
);
attempt("createHmac unknown", () => crypto.createHmac("sha4-256", SHORT_KEY));
attempt("createHmac xof", () => crypto.createHmac("shake256", SHORT_KEY));
attempt("createHmac unknown, bad key", () => crypto.createHmac("sha4-256", 42));
attempt("createHmac number", () => crypto.createHmac(256, SHORT_KEY));
attempt("hash unknown", () => crypto.hash("sha4-256", INPUT));
attempt("hash number", () => crypto.hash(256, INPUT));
attempt("hash length on sha256", () => crypto.hash("sha256", INPUT, { outputLength: 5 }));
attempt("hash digest length on sha256", () =>
	crypto.hash("sha256", INPUT, { outputLength: 32 }),
);
attempt("hash negative length", () =>
	crypto.hash("shake128", INPUT, { outputLength: -1 }),
);
attempt("hash string length", () =>
	crypto.hash("shake128", INPUT, { outputLength: "5" }),
);
attempt("hash unknown, bad input", () => crypto.hash("sha4-256", 42));
attempt("hash ArrayBuffer input", () => crypto.hash("sha256", new ArrayBuffer(4)));
attempt("hash unknown encoding", () => crypto.hash("sha256", INPUT, "fictional"));
attempt("hash numeric encoding", () =>
	crypto.hash("sha256", INPUT, { outputEncoding: 5 }),
);
attempt("hash null options", () => crypto.hash("sha256", INPUT, null));
attempt("hash buffer encoding", () =>
	crypto.hash("sha3-224", INPUT, { outputEncoding: "BUFFER" }).toString("hex"),
);
attempt("pbkdf2 unknown", () => crypto.pbkdf2Sync("fictional", "salt", 1, 8, "sha4-256"));
attempt("hkdf unknown", () =>
	crypto.hkdfSync("sha4-256", "fictional", "salt", "info", 8),
);
