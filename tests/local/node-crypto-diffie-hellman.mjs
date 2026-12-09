// Finite-field Diffie-Hellman: groups, custom primes, fixed private keys and Node's errors.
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
const hex = (value) => Buffer.from(value).toString("hex");
const modp2 = crypto.getDiffieHellman("modp2").getPrime();
const prime = BigInt(`0x${modp2.toString("hex")}`);
const bytes = (value) => {
	const text = value.toString(16);
	return Buffer.from(text.length % 2 === 0 ? text : `0${text}`, "hex");
};

for (const name of [
	"modp1",
	"modp2",
	"modp5",
	"modp14",
	"modp15",
	"modp16",
	"modp17",
	"modp18",
]) {
	show(name, () => {
		const group = crypto.getDiffieHellman(name);
		const digest = crypto.createHash("sha256").update(group.getPrime()).digest("hex");
		return `${group.getPrime().length} ${digest.slice(0, 16)} ${group.getGenerator("hex")} ${group.verifyError}`;
	});
}
show("group names", () => crypto.getDiffieHellman("MODP2").getPrime().length);
show("unknown group", () => crypto.getDiffieHellman("modp3"));
show("group name type", () => crypto.getDiffieHellman(14));
show("same factory", () => crypto.createDiffieHellmanGroup === crypto.getDiffieHellman);
show("factory shape", () =>
	[
		crypto.createDiffieHellman,
		crypto.getDiffieHellman,
		crypto.DiffieHellman,
		crypto.DiffieHellmanGroup,
	]
		.map((fn) => `${fn.name}/${fn.length}`)
		.join(" "),
);
show("prototype", () =>
	Object.keys(crypto.DiffieHellman.prototype)
		.map(
			(key) =>
				`${key}:${crypto.DiffieHellman.prototype[key].name}/${crypto.DiffieHellman.prototype[key].length}`,
		)
		.join(" "),
);
show("group prototype", () => Object.keys(crypto.DiffieHellmanGroup.prototype).join(","));
show(
	"shared methods",
	() =>
		crypto.DiffieHellmanGroup.prototype.computeSecret ===
		crypto.DiffieHellman.prototype.computeSecret,
);
show("instances", () => {
	const group = crypto.DiffieHellmanGroup("modp2");
	const custom = crypto.DiffieHellman(modp2, 2);
	return `${group instanceof crypto.DiffieHellmanGroup} ${group instanceof crypto.DiffieHellman} ${custom instanceof crypto.DiffieHellman}`;
});
show("verifyError descriptor", () => {
	const group = crypto.getDiffieHellman("modp14");
	return `${Object.keys(group)} ${JSON.stringify(Object.getOwnPropertyDescriptor(group, "verifyError"))}`;
});

// Fixed private keys make every derived value a known answer.
const alice = crypto.createDiffieHellman(modp2, 2);
alice.setPrivateKey(Buffer.from("0123456789abcdef", "hex"));
const bob = crypto.createDiffieHellman(
	modp2.toString("base64"),
	"base64",
	Buffer.from([2]),
);
bob.setPrivateKey("fedcba9876543210", "hex");
show("no public key yet", () => alice.getPublicKey());
show("alice public", () => alice.generateKeys("hex"));
show(
	"generateKeys keeps the key",
	() => alice.generateKeys("hex") === alice.getPublicKey("hex"),
);
show("bob public", () => hex(bob.generateKeys()));
show("alice secret", () => alice.computeSecret(bob.getPublicKey()).toString("hex"));
show("bob secret", () =>
	bob.computeSecret(alice.getPublicKey("base64"), "base64", "hex"),
);
show("private key", () => `${alice.getPrivateKey("hex")} ${bob.getPrivateKey().length}`);
show("setters return this", () => alice.setPublicKey(alice.getPublicKey()) === alice);
show("trimmed keys", () => {
	const dh = crypto.createDiffieHellman(modp2, 2);
	dh.setPrivateKey(Buffer.from([0, 0, 7]));
	dh.setPublicKey(Buffer.from([0, 9]));
	return `${dh.getPrivateKey("hex")} ${dh.getPublicKey("hex")} ${dh.generateKeys("hex")}`;
});
show("zero private key", () => {
	const dh = crypto.createDiffieHellman(modp2, 2);
	dh.setPrivateKey(Buffer.from([0]));
	return `${dh.generateKeys("hex")} ${dh.getPrivateKey()}`;
});
show("private key above the prime", () => {
	const dh = crypto.createDiffieHellman(modp2, 2);
	dh.setPrivateKey(Buffer.concat([Buffer.from([1]), modp2]));
	return dh
		.computeSecret(Buffer.from([2]))
		.toString("hex")
		.slice(0, 32);
});
show("padded secret", () => {
	const dh = crypto.createDiffieHellman(modp2, 2);
	dh.setPrivateKey(Buffer.from([1]));
	return hex(dh.computeSecret(Buffer.from([2])));
});
show("generator 5", () => {
	const dh = crypto.createDiffieHellman(modp2, 5);
	dh.setPrivateKey(Buffer.from([3]));
	return `${dh.generateKeys("hex")} ${dh.getGenerator("hex")} ${dh.verifyError}`;
});
show("small prime with a key", () => {
	const dh = crypto.createDiffieHellman(Buffer.from([23]), 5);
	dh.setPrivateKey(Buffer.from([3]));
	return `${dh.generateKeys("hex")} ${dh.verifyError}`;
});

for (const [name, value] of [
	["0", 0n],
	["1", 1n],
	["2", 2n],
	["p - 2", prime - 2n],
	["p - 1", prime - 1n],
	["p", prime],
]) {
	show(`peer ${name}`, () => alice.computeSecret(bytes(value)).length);
}
show("peer empty", () => alice.computeSecret(Buffer.alloc(0)));
show("peer object", () => alice.computeSecret({}));
show("peer string", () => alice.computeSecret("abc").length);
show("secret without a private key", () =>
	crypto.createDiffieHellman(modp2, 2).computeSecret(Buffer.from([5])),
);
show("secret over a small prime", () => {
	const dh = crypto.createDiffieHellman(Buffer.from([23]), 5);
	dh.setPrivateKey(Buffer.from([3]));
	return dh.computeSecret(Buffer.from([4]));
});
show("keys over a small prime", () =>
	crypto.createDiffieHellman(Buffer.from([23]), 5).generateKeys(),
);
show("keys over an even prime", () => {
	const even = Buffer.from(modp2);
	even[even.length - 1] ^= 1;
	const dh = crypto.createDiffieHellman(even, 2);
	dh.setPrivateKey(Buffer.from([3]));
	return dh.generateKeys();
});
show("no private key", () => crypto.getDiffieHellman("modp2").getPrivateKey());
show("setPublicKey type", () => crypto.createDiffieHellman(modp2, 2).setPublicKey(5));
show("setPrivateKey missing", () => crypto.createDiffieHellman(modp2, 2).setPrivateKey());
show("group has no setters", () => typeof crypto.getDiffieHellman("modp2").setPrivateKey);
show("verifyError is read-only", () => {
	const dh = crypto.createDiffieHellman(modp2, 2);
	try {
		dh.verifyError = 5;
	} catch (error) {
		return `${error instanceof TypeError} ${dh.verifyError}`;
	}
});

// verifyError carries OpenSSL's DH_check codes.
const mersenne521 = Buffer.from(`01${"ff".repeat(65)}`, "hex");
const evenPrime = Buffer.from(modp2);
evenPrime[evenPrime.length - 1] ^= 1;
const composite = Buffer.from(modp2);
composite[composite.length - 1] ^= 2;
for (const [name, p, g] of [
	["modp2 prime", modp2, 2],
	["modp2 prime generator 3", modp2, 3],
	["modp14 prime", crypto.getDiffieHellman("modp14").getPrime(), 2],
	["modp14 prime generator 5", crypto.getDiffieHellman("modp14").getPrime(), 5],
	["even", evenPrime, 2],
	["composite", composite, 2],
	["not safe", mersenne521, 2],
	["23", Buffer.from([23]), 5],
	["61", Buffer.from([61]), 2],
	["23 generator 22", Buffer.from([23]), 22],
	["2", Buffer.from([2]), 2],
	["3", Buffer.from([3]), 2],
	["empty", Buffer.alloc(0), 2],
	["too large", Buffer.alloc(1260, 0xff), 2],
	["generator p - 1", modp2, bytes(prime - 1n)],
]) {
	show(`verifyError ${name}`, () => crypto.createDiffieHellman(p, g).verifyError);
}

for (const [name, args] of [
	["no arguments", []],
	["object", [{}]],
	["fraction", [1.5]],
	["beyond int32", [2 ** 31]],
	["size 1", [1]],
	["size -1", [-1]],
	["size 64", [64]],
	["size 10001", [10001]],
	["size with a buffer generator", [512, Buffer.from([2])]],
	["size with generator 1", [512, 1]],
	["generator 1", [modp2, 1]],
	["generator -5", [modp2, -5]],
	["generator 2.5", [modp2, 2.5]],
	["generator object", [modp2, {}]],
	["generator buffer 1", [modp2, Buffer.from([1])]],
	["generator equal to the prime", [modp2, modp2]],
	["generator 0 means 2", [modp2, 0]],
	["string prime", ["17", 2]],
	["hex prime", ["17", "hex", "05", "hex"]],
	["encoding skipped", ["17", "hex", 5]],
	["unknown encoding is the generator", ["17", "nope", 5]],
]) {
	show(`create ${name}`, () => {
		const dh = crypto.createDiffieHellman(...args);
		return `${dh.getPrime("hex")} ${dh.getGenerator("hex")} ${dh.verifyError}`;
	});
}

// Generated parameters are random; check their shape and that they agree.
show("generated 512-bit group", () => {
	const a = crypto.createDiffieHellman(512);
	const p = BigInt(`0x${a.getPrime("hex")}`);
	const b = crypto.createDiffieHellman(a.getPrime(), a.getGenerator());
	a.generateKeys();
	b.generateKeys();
	return `${a.getPrime().length} ${p % 24n} ${a.getGenerator("hex")} ${a.verifyError} ${a.computeSecret(b.getPublicKey()).equals(b.computeSecret(a.getPublicKey()))}`;
});
show("generated 520-bit group, generator 5", () => {
	const dh = crypto.createDiffieHellman(520, 5);
	return `${dh.getPrime().length} ${BigInt(`0x${dh.getPrime("hex")}`) % 60n} ${dh.verifyError}`;
});
for (const name of ["modp1", "modp2", "modp5", "modp14", "modp15", "modp16"]) {
	show(`${name} agreement`, () => {
		const a = crypto.getDiffieHellman(name);
		const b = crypto.createDiffieHellmanGroup(name);
		const key = a.generateKeys();
		b.generateKeys();
		return `${key.length <= a.getPrime().length} ${a.computeSecret(b.getPublicKey()).equals(b.computeSecret(key))}`;
	});
}
