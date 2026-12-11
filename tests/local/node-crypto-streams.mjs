import crypto from "node:crypto";
import {
	createReadStream,
	createWriteStream,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Duplex,
	PassThrough,
	Readable,
	Transform,
	Writable,
	pipeline,
} from "node:stream";
import { pipeline as pipelineAsync } from "node:stream/promises";
const scenario = process.env.NODE_CRYPTO_STREAMS_CASE;
const KEY = Buffer.alloc(32, 7);
const IV = Buffer.alloc(16, 3);
const hex = (buffer) => Buffer.from(buffer).toString("hex");
const digest = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
// A deterministic fictional payload spanning several stream chunks. Byte i is
// (i * 31 + 7) & 0xff, which repeats every 256 bytes, so a native fill builds it: a
// 200,000-step callback took about a minute interpreted under GC stress.
const PATTERN = Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 31 + 7) & 0xff));
const PLAINTEXT = Buffer.alloc(200_000, PATTERN);

// Fixed fictional key, generated once with Node.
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

const collect = (stream) =>
	new Promise((resolve, reject) => {
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(chunks));
	});
const sink = (chunks) =>
	new Writable({
		write(chunk, _encoding, callback) {
			chunks.push(chunk);
			callback();
		},
	});
const run = (label, operation) =>
	operation().then(
		(value) => console.log(label, value),
		(error) => console.log(label, "error", error.name, error.code, error.message),
	);

if (scenario === "files") {
	const directory = mkdtempSync(join(tmpdir(), "mal-crypto-streams-"));
	try {
		const plain = join(directory, "plain.bin");
		const encrypted = join(directory, "encrypted.bin");
		const decrypted = join(directory, "decrypted.bin");
		writeFileSync(plain, PLAINTEXT);
		await run("encrypt file", async () => {
			await pipelineAsync(
				createReadStream(plain),
				crypto.createCipheriv("aes-256-cbc", KEY, IV),
				createWriteStream(encrypted),
			);
			const bytes = readFileSync(encrypted);
			const oneShot = crypto.createCipheriv("aes-256-cbc", KEY, IV);
			return `${bytes.length} ${digest(bytes)} ${bytes.equals(Buffer.concat([oneShot.update(PLAINTEXT), oneShot.final()]))}`;
		});
		await run("decrypt file", async () => {
			await pipelineAsync(
				createReadStream(encrypted),
				crypto.createDecipheriv("aes-256-cbc", KEY, IV),
				createWriteStream(decrypted),
			);
			return readFileSync(decrypted).equals(PLAINTEXT);
		});
		await new Promise((resolve) =>
			pipeline(
				createReadStream(plain),
				crypto.createHash("sha256"),
				sink([]),
				(error) => {
					console.log("callback pipeline", error ?? "done");
					resolve();
				},
			),
		);
		await run("hash of piped file", async () => {
			const hash = createReadStream(plain).pipe(crypto.createHash("sha256"));
			hash.setEncoding("hex");
			return (await collect(hash)).join("");
		});
		await run("hmac of piped file", async () => {
			const hmac = crypto.createHmac("sha512", "fictional secret");
			await pipelineAsync(createReadStream(plain), hmac);
			return hex(hmac.read());
		});
		await run("decrypt with the wrong key", async () => {
			await pipelineAsync(
				createReadStream(encrypted),
				crypto.createDecipheriv("aes-256-cbc", Buffer.alloc(32, 8), IV),
				sink([]),
			);
			return "no error";
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
} else if (scenario === "manual") {
	const cipher = crypto.createCipheriv("aes-128-ctr", KEY.subarray(0, 16), IV);
	cipher.write("fictional ");
	cipher.end("stream text");
	console.log("write/end/read", hex(cipher.read()));
	const encrypted = crypto.createCipheriv("aes-256-cbc", KEY, IV);
	encrypted.setEncoding("base64");
	const text = [];
	encrypted.on("data", (chunk) => text.push(chunk));
	encrypted.on("end", () => console.log("base64 events", text.join("")));
	encrypted.write(Buffer.from("first chunk "));
	encrypted.write("second chunk", "utf8");
	encrypted.end();
	await new Promise((resolve) => encrypted.on("end", resolve));
	const hash = crypto.createHash("sha1");
	hash.on("finish", () => console.log("hash finish"));
	hash.end("fictional");
	console.log("hash read", hex(hash.read()));
	console.log(
		"update and digest",
		crypto.createHash("sha1").update("fictional").digest("hex"),
	);
	const gcm = crypto.createCipheriv("aes-256-gcm", KEY, IV.subarray(0, 12));
	gcm.setAAD(Buffer.from("fictional header"));
	const sealed = Buffer.concat(
		await collect(Readable.from([Buffer.from("sealed text")]).pipe(gcm)),
	);
	console.log("gcm", hex(sealed), hex(gcm.getAuthTag()));
	const opener = crypto.createDecipheriv("aes-256-gcm", KEY, IV.subarray(0, 12));
	opener.setAAD(Buffer.from("fictional header"));
	opener.setAuthTag(gcm.getAuthTag());
	console.log(
		"gcm opened",
		Buffer.concat(await collect(Readable.from([sealed]).pipe(opener))).toString(),
	);
	const objects = [
		crypto.createHash("md5"),
		crypto.createHmac("sha256", "k"),
		crypto.createCipheriv("aes-256-cbc", KEY, IV),
		crypto.createDecipheriv("aes-256-cbc", KEY, IV),
		crypto.createSign("sha256"),
		crypto.createVerify("sha256"),
	];
	for (const object of objects)
		console.log(
			object.constructor.name,
			object instanceof Transform,
			typeof object.write,
			typeof object.end,
		);
} else if (scenario === "sign") {
	const signer = crypto.createSign("sha256");
	await pipelineAsync(Readable.from(["fictional ", "signed ", "message"]), signer);
	const signature = signer.sign(RSA_PKCS8);
	console.log("sign", hex(signature));
	const verifier = crypto.createVerify("sha256");
	await pipelineAsync(Readable.from([Buffer.from("fictional signed message")]), verifier);
	console.log("verify", verifier.verify(crypto.createPublicKey(RSA_PKCS8), signature));
	const written = crypto.createSign("sha256");
	written.write("fictional signed ");
	written.end("message");
	await new Promise((resolve) => written.on("finish", resolve));
	console.log("write/end sign", hex(written.sign(RSA_PKCS8)) === hex(signature));
} else if (scenario === "lazy") {
	// LazyTransform builds the stream state on first access, so these read it like any Transform.
	const create = {
		Hash: () => crypto.createHash("sha256"),
		Cipheriv: () => crypto.createCipheriv("aes-256-cbc", KEY, IV),
	};
	for (const [name, make] of Object.entries(create)) {
		const fresh = make();
		console.log(
			name,
			fresh.readable,
			fresh.writable,
			fresh.destroyed,
			fresh.readableFlowing,
			fresh.writableFinished,
		);
		console.log(name, typeof make()._readableState, typeof make()._writableState);
		console.log(name, make() instanceof Writable);
	}
	// A deleted state is missing again, so reading it rebuilds both states.
	const rebuilt = crypto.createHash("sha256");
	const readable = rebuilt._readableState;
	delete rebuilt._writableState;
	const writable = rebuilt._writableState;
	console.log(
		"rebuilt state",
		typeof writable,
		writable.decodeStrings,
		rebuilt._readableState === readable,
		rebuilt.update("x").digest("hex").slice(0, 16),
	);
	const assigned = crypto.createHash("sha1");
	assigned._readableState = "replaced";
	console.log("assigned state", assigned._readableState, Object.keys(assigned).join(","));
	console.log(
		"own keys",
		Object.keys(crypto.createHash("md5").setEncoding("hex")).join(","),
	);
} else if (scenario === "writable") {
	for (const [name, value] of [
		["Transform", new Transform()],
		["Readable", new Readable()],
		["plain", {}],
	])
		console.log(name, value instanceof Writable);
	class Sink extends Writable {}
	console.log(
		"subclass",
		new Duplex() instanceof Sink,
		{ _writableState: new Writable()._writableState } instanceof Writable,
		{ _writableState: {} } instanceof Writable,
	);
	for (const stream of [new Writable(), crypto.createSign("sha256")]) {
		stream.on("error", (error) =>
			console.log(
				stream.constructor.name,
				"pipe error",
				error.name,
				error.code,
				error.message,
			),
		);
		console.log(stream.constructor.name, "pipe returns", stream.pipe(new PassThrough()));
		await new Promise((resolve) => stream.on("close", resolve));
		console.log(stream.constructor.name, "destroyed", stream.destroyed);
	}
} else throw new Error(`Unknown case: ${scenario}`);
