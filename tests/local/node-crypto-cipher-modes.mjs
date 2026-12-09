// ECB, Triple DES, CFB, OFB and CCM in createCipheriv and createDecipheriv, against Node.
import crypto from "node:crypto";

const show = (name, fn) => {
	try {
		console.log(`${name}: ${fn()}`);
	} catch (error) {
		const openssl =
			error.library === undefined ? "" : ` [${error.library}: ${error.reason}]`;
		console.log(`${name}: ${String(error)} ${error.code ?? ""}${openssl}`);
	}
};
const bytes = (length, seed) =>
	Buffer.from(Array.from({ length }, (_, i) => (i * 31 + seed) & 0xff));
const message = bytes(53, 7);

// Feeds the message in uneven pieces so partial blocks and keystream offsets carry over.
const run = (direction, name, key, iv, data, pieces, options) => {
	const cipher = direction(name, key, iv, options);
	const out = [];
	let at = 0;
	for (const size of pieces) {
		out.push(cipher.update(data.subarray(at, at + size)));
		at += size;
	}
	out.push(cipher.update(data.subarray(at)), cipher.final());
	return Buffer.concat(out);
};

const ciphers = [
	["aes-128-ecb", 16, 0],
	["aes-192-ecb", 24, 0],
	["aes-256-ecb", 32, 0],
	["des-ede3-cbc", 24, 8],
	["des-ede3", 24, 0],
	["des-ede3-ecb", 24, 0],
	["des-ede-cbc", 16, 8],
	["des-ede", 16, 0],
	["des-ede3-cfb", 24, 8],
	["des-ede3-ofb", 24, 8],
	["des-ede3-cfb8", 24, 8],
	["des-ede3-cfb1", 24, 8],
	["des-ede-cfb", 16, 8],
	["des-ede-ofb", 16, 8],
	["des3", 24, 8],
	["aes-128-cfb", 16, 16],
	["aes-192-cfb", 24, 16],
	["aes-256-cfb", 32, 16],
	["aes-128-cfb8", 16, 16],
	["aes-256-cfb8", 32, 16],
	["aes-128-cfb1", 16, 16],
	["aes-256-cfb1", 32, 16],
	["aes-128-ofb", 16, 16],
	["aes-192-ofb", 24, 16],
	["aes-256-ofb", 32, 16],
	["aes128", 16, 16],
];
for (const [name, keyLength, ivLength] of ciphers) {
	show(name, () => {
		const key = bytes(keyLength, 1);
		const iv = ivLength === 0 ? null : bytes(ivLength, 2);
		const whole = run(crypto.createCipheriv, name, key, iv, message, []);
		const split = run(crypto.createCipheriv, name, key, iv, message, [1, 7, 9, 17]);
		const plain = run(crypto.createDecipheriv, name, key, iv, whole, [3, 5, 16]);
		return `${whole.toString("hex")} ${split.equals(whole)} ${plain.equals(message)}`;
	});
	show(`${name} info`, () => JSON.stringify(crypto.getCipherInfo(name)));
	show(`${name} listed`, () => crypto.getCiphers().includes(name));
}

show("ecb without padding", () => {
	const key = bytes(16, 3);
	const cipher = crypto.createCipheriv("aes-128-ecb", key, null).setAutoPadding(false);
	const ct = Buffer.concat([cipher.update(bytes(32, 4)), cipher.final()]);
	const decipher = crypto
		.createDecipheriv("aes-128-ecb", key, null)
		.setAutoPadding(false);
	return `${ct.toString("hex")} ${Buffer.concat([decipher.update(ct), decipher.final()]).equals(bytes(32, 4))}`;
});
show("ecb bad padding", () => {
	const decipher = crypto.createDecipheriv("aes-128-ecb", bytes(16, 3), null);
	return Buffer.concat([decipher.update(bytes(16, 9)), decipher.final()]);
});
show("des-ede3-cbc partial block", () => {
	const cipher = crypto
		.createCipheriv("des-ede3-cbc", bytes(24, 1), bytes(8, 2))
		.setAutoPadding(false);
	cipher.update(bytes(5, 1));
	return cipher.final();
});
show("ecb empty iv", () =>
	crypto.createCipheriv("aes-256-ecb", bytes(32, 1), Buffer.alloc(0)).final("hex"),
);
show("ecb undefined iv", () =>
	crypto.createCipheriv("aes-256-ecb", bytes(32, 1), undefined),
);
show("ecb with an iv", () =>
	crypto.createCipheriv("aes-256-ecb", bytes(32, 1), bytes(16, 2)),
);
show("cbc with null iv", () => crypto.createCipheriv("des-ede3-cbc", bytes(24, 1), null));
show("des-ede3 wrong key", () =>
	crypto.createCipheriv("des-ede3-cbc", bytes(16, 1), bytes(8, 2)),
);
show("des-ede3 wrong iv", () =>
	crypto.createCipheriv("des-ede3-cbc", bytes(24, 1), bytes(16, 2)),
);
show("cfb wrong iv", () =>
	crypto.createCipheriv("aes-128-cfb", bytes(16, 1), bytes(12, 2)),
);
show("cfb has no aad", () =>
	crypto
		.createCipheriv("aes-128-cfb", bytes(16, 1), bytes(16, 2))
		.setAAD(Buffer.from("x")),
);
show("cfb string output", () => {
	const cipher = crypto.createCipheriv("aes-256-cfb", bytes(32, 1), bytes(16, 2));
	return (
		cipher.update("hello", "utf8", "base64") +
		cipher.update(" world", "utf8", "base64") +
		cipher.final("base64")
	);
});
for (const name of [
	"bf-cbc",
	"bf-ecb",
	"blowfish",
	"des-cbc",
	"des-ecb",
	"rc4",
	"cast5-cbc",
	"idea-cbc",
	"seed-cbc",
	"rc2-cbc",
]) {
	show(`legacy ${name}`, () => crypto.createCipheriv(name, bytes(16, 1), bytes(8, 2)));
}
show("unknown cipher", () =>
	crypto.createCipheriv("aes-128-xyz", bytes(16, 1), bytes(16, 2)),
);

// CCM: the message length is fixed up front and the message goes in one update().
const ccm = (name, keyLength, nonceLength, tagLength, aad, plaintext) => {
	const key = bytes(keyLength, 5);
	const nonce = bytes(nonceLength, 6);
	const cipher = crypto.createCipheriv(name, key, nonce, { authTagLength: tagLength });
	if (aad !== undefined) cipher.setAAD(aad, { plaintextLength: plaintext.length });
	const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	const tag = cipher.getAuthTag();
	const decipher = crypto.createDecipheriv(name, key, nonce, {
		authTagLength: tagLength,
	});
	decipher.setAuthTag(tag);
	if (aad !== undefined) decipher.setAAD(aad, { plaintextLength: ct.length });
	const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
	return `${ct.toString("hex")} ${tag.toString("hex")} ${plain.equals(plaintext)}`;
};
show("aes-128-ccm", () =>
	ccm("aes-128-ccm", 16, 12, 16, Buffer.from("aad"), Buffer.from("hello")),
);
show("aes-192-ccm", () => ccm("aes-192-ccm", 24, 13, 8, Buffer.from("header"), message));
show("aes-256-ccm", () => ccm("aes-256-ccm", 32, 7, 4, undefined, message));
show("aes-256-ccm long aad", () =>
	ccm("aes-256-ccm", 32, 11, 12, bytes(70000, 5), bytes(40, 6)),
);
show("aes-128-ccm tag 6 nonce 10", () =>
	ccm("aes-128-ccm", 16, 10, 6, Buffer.alloc(0), bytes(33, 9)),
);
show("id-aes128-ccm", () =>
	ccm("id-aes128-ccm", 16, 12, 10, Buffer.from("x"), bytes(16, 1)),
);
show("ccm empty message", () => {
	const cipher = crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(12, 6), {
		authTagLength: 16,
	});
	return `${cipher.final("hex")}|${cipher.getAuthTag().toString("hex")}`;
});
show("ccm aad with an empty message", () => {
	const cipher = crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(12, 6), {
		authTagLength: 14,
	});
	cipher.setAAD(Buffer.from("aad"), { plaintextLength: 0 });
	return `${cipher.final("hex")}|${cipher.getAuthTag().toString("hex")}`;
});
show("ccm needs authTagLength", () =>
	crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(12, 6)),
);
show("ccm odd tag length", () =>
	crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(12, 6), { authTagLength: 5 }),
);
show("ccm short nonce", () =>
	crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(6, 6), { authTagLength: 16 }),
);
show("ccm long nonce", () =>
	crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(14, 6), { authTagLength: 16 }),
);
const ccmCipher = () =>
	crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(13, 6), { authTagLength: 16 });
show("ccm aad without plaintextLength", () => ccmCipher().setAAD(Buffer.from("a")));
show("ccm negative plaintextLength", () =>
	ccmCipher().setAAD(Buffer.from("a"), { plaintextLength: -1 }),
);
show("ccm plaintextLength too long", () =>
	ccmCipher().setAAD(Buffer.from("a"), { plaintextLength: 70000 }),
);
show("ccm message too long", () => ccmCipher().update(Buffer.alloc(70000)).length);
show("ccm length mismatch", () => {
	const cipher = ccmCipher();
	cipher.setAAD(Buffer.from("a"), { plaintextLength: 3 });
	return cipher.update("hello");
});
show("ccm second update", () => {
	const cipher = ccmCipher();
	cipher.update("he");
	return cipher.update("llo");
});
show("ccm tag before final", () => {
	const cipher = ccmCipher();
	cipher.update("x");
	return cipher.getAuthTag();
});
const sealed = (() => {
	const cipher = crypto.createCipheriv("aes-128-ccm", bytes(16, 5), bytes(12, 6), {
		authTagLength: 16,
	});
	cipher.setAAD(Buffer.from("aad"), { plaintextLength: 5 });
	return [Buffer.concat([cipher.update("hello"), cipher.final()]), cipher.getAuthTag()];
})();
const ccmDecipher = () =>
	crypto.createDecipheriv("aes-128-ccm", bytes(16, 5), bytes(12, 6), {
		authTagLength: 16,
	});
show("ccm wrong tag", () => {
	const decipher = ccmDecipher();
	const tag = Buffer.from(sealed[1]);
	tag[0] ^= 1;
	decipher.setAuthTag(tag);
	decipher.setAAD(Buffer.from("aad"), { plaintextLength: 5 });
	const out = decipher.update(sealed[0]);
	return `${out.length} ${decipher.final()}`;
});
show("ccm missing tag", () => {
	const decipher = ccmDecipher();
	decipher.setAAD(Buffer.from("aad"), { plaintextLength: 5 });
	const out = decipher.update(sealed[0]);
	return `${out.length} ${decipher.final()}`;
});
show("ccm tag length must match", () =>
	ccmDecipher().setAuthTag(sealed[1].subarray(0, 8)),
);
show("ccm wrong aad", () => {
	const decipher = ccmDecipher();
	decipher.setAuthTag(sealed[1]);
	decipher.setAAD(Buffer.from("aaa"), { plaintextLength: 5 });
	decipher.update(sealed[0]);
	return decipher.final();
});
show("gcm accepts plaintextLength", () => {
	const cipher = crypto.createCipheriv("aes-128-gcm", bytes(16, 5), bytes(12, 6));
	return cipher.setAAD(Buffer.from("x"), { plaintextLength: 5 }) === cipher;
});
