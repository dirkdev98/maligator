// checkPrime, checkPrimeSync, generatePrime and generatePrimeSync against Node.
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
const bits = (prime) => prime.toString(2).length;
const fromBuffer = (buffer) => BigInt(`0x${Buffer.from(buffer).toString("hex") || "0"}`);

show("shape", () =>
	[
		crypto.checkPrime,
		crypto.checkPrimeSync,
		crypto.generatePrime,
		crypto.generatePrimeSync,
	]
		.map((fn) => `${fn.name}/${fn.length}`)
		.join(" "),
);

for (const candidate of [
	0n,
	1n,
	2n,
	3n,
	4n,
	7n,
	9n,
	561n,
	7919n,
	2n ** 61n - 1n,
	2n ** 127n - 1n,
	2n ** 128n + 1n,
	2n ** 521n - 1n,
	(2n ** 89n - 1n) * (2n ** 107n - 1n),
]) {
	show(`checkPrimeSync ${candidate}`, () => crypto.checkPrimeSync(candidate));
}
show("checkPrimeSync Buffer", () =>
	crypto.checkPrimeSync(Buffer.from("00000007", "hex")),
);
show("checkPrimeSync ArrayBuffer", () =>
	crypto.checkPrimeSync(new Uint8Array([0, 0x0d]).buffer),
);
show("checkPrimeSync DataView", () =>
	crypto.checkPrimeSync(new DataView(new Uint8Array([0x0b]).buffer)),
);
show("checkPrimeSync Uint16Array", () =>
	crypto.checkPrimeSync(new Uint16Array([0x0700])),
);
show("checkPrimeSync empty", () => crypto.checkPrimeSync(Buffer.alloc(0)));
show("checkPrimeSync zeros", () => crypto.checkPrimeSync(new Uint8Array(3)));
show("checkPrimeSync checks", () => crypto.checkPrimeSync(7n, { checks: 10 }));
show("checkPrimeSync undefined options", () => crypto.checkPrimeSync(7n, undefined));
show("checkPrimeSync undefined checks", () =>
	crypto.checkPrimeSync(7n, { checks: undefined }),
);
show("checkPrimeSync negative", () => crypto.checkPrimeSync(-7n));
show("checkPrimeSync number", () => crypto.checkPrimeSync(7));
show("checkPrimeSync string", () => crypto.checkPrimeSync("7"));
show("checkPrimeSync negative checks", () => crypto.checkPrimeSync(7n, { checks: -1 }));
show("checkPrimeSync fractional checks", () =>
	crypto.checkPrimeSync(7n, { checks: 1.5 }),
);
show("checkPrimeSync string checks", () => crypto.checkPrimeSync(7n, { checks: "1" }));
show("checkPrimeSync number options", () => crypto.checkPrimeSync(7n, 1));
show("checkPrimeSync null options", () => crypto.checkPrimeSync(7n, null));
show("checkPrimeSync array options", () => crypto.checkPrimeSync(7n, []));
show("checkPrime without callback", () => crypto.checkPrime(7n));
show("checkPrime bad callback", () => crypto.checkPrime(7n, {}, 1));
show("checkPrime number options", () => crypto.checkPrime(7n, 1, () => {}));
show("checkPrime negative", () => crypto.checkPrime(-1n, () => {}));

show("generatePrimeSync 2", () => crypto.generatePrimeSync(2, { bigint: true }));
show("generatePrimeSync 3", () => crypto.generatePrimeSync(3, { bigint: true }));
show("generatePrimeSync safe 3", () =>
	crypto.generatePrimeSync(3, { safe: true, bigint: true }),
);
show("generatePrimeSync 4 add 4", () =>
	crypto.generatePrimeSync(4, { add: 4n, bigint: true }),
);
show("generatePrimeSync 3 add 4 rem 3", () =>
	crypto.generatePrimeSync(3, { add: 4n, rem: 3n, bigint: true }),
);
show("generatePrimeSync ArrayBuffer", () => {
	const prime = crypto.generatePrimeSync(16);
	return `${Object.prototype.toString.call(prime)} ${prime.byteLength} ${bits(fromBuffer(prime))}`;
});
show("generatePrimeSync 17 bits", () => crypto.generatePrimeSync(17).byteLength);
for (const size of [8, 31, 64, 65, 256, 512]) {
	show(`generatePrimeSync ${size}`, () => {
		const prime = crypto.generatePrimeSync(size, { bigint: true });
		// OpenSSL sets the top two bits of a prime without `add`.
		return `${typeof prime} ${bits(prime)} ${prime >> BigInt(size - 2)} ${crypto.checkPrimeSync(prime)}`;
	});
}
show("generatePrimeSync safe 128", () => {
	const prime = crypto.generatePrimeSync(128, { bigint: true, safe: true });
	return `${bits(prime)} ${crypto.checkPrimeSync(prime)} ${crypto.checkPrimeSync((prime - 1n) / 2n)}`;
});
show("generatePrimeSync add rem", () => {
	const prime = crypto.generatePrimeSync(64, { bigint: true, add: 12n, rem: 11n });
	return `${bits(prime)} ${prime % 12n} ${crypto.checkPrimeSync(prime)}`;
});
show("generatePrimeSync add", () => {
	const prime = crypto.generatePrimeSync(64, { bigint: true, add: 10n });
	return `${bits(prime)} ${prime % 10n} ${crypto.checkPrimeSync(prime)}`;
});
show("generatePrimeSync safe add rem", () => {
	const prime = crypto.generatePrimeSync(64, {
		bigint: true,
		add: 24n,
		rem: 23n,
		safe: true,
	});
	return `${bits(prime)} ${prime % 24n} ${crypto.checkPrimeSync((prime - 1n) / 2n)}`;
});
show("generatePrimeSync buffer add rem", () => {
	const prime = crypto.generatePrimeSync(32, {
		add: Buffer.from([12]),
		rem: new Uint8Array([11]).buffer,
	});
	return fromBuffer(prime) % 12n;
});
show(
	"generatePrimeSync undefined options",
	() =>
		crypto.generatePrimeSync(8, {
			add: undefined,
			rem: undefined,
			safe: undefined,
			bigint: undefined,
		}).byteLength,
);
show(
	"generatePrimeSync rem without add",
	() => crypto.generatePrimeSync(8, { bigint: true, rem: 3n }) > 0n,
);
show("generatePrimeSync 0", () => crypto.generatePrimeSync(0));
show("generatePrimeSync 1", () => crypto.generatePrimeSync(1));
show("generatePrimeSync safe 2", () => crypto.generatePrimeSync(2, { safe: true }));
show("generatePrimeSync safe 4", () => crypto.generatePrimeSync(4, { safe: true }));
show("generatePrimeSync -1", () => crypto.generatePrimeSync(-1));
show("generatePrimeSync 1.5", () => crypto.generatePrimeSync(1.5));
show("generatePrimeSync string", () => crypto.generatePrimeSync("8"));
show("generatePrimeSync 2^31", () => crypto.generatePrimeSync(2 ** 31));
show("generatePrimeSync number options", () => crypto.generatePrimeSync(8, 1));
show("generatePrimeSync array options", () => crypto.generatePrimeSync(8, []));
show("generatePrimeSync bigint option", () => crypto.generatePrimeSync(8, { bigint: 1 }));
show("generatePrimeSync safe option", () => crypto.generatePrimeSync(8, { safe: 1 }));
show("generatePrimeSync add option", () => crypto.generatePrimeSync(8, { add: 1 }));
show("generatePrimeSync rem option", () => crypto.generatePrimeSync(8, { rem: "1" }));
show("generatePrimeSync add too wide", () => crypto.generatePrimeSync(8, { add: 1024n }));
show("generatePrimeSync add as wide as size", () =>
	crypto.generatePrimeSync(8, { add: 256n }),
);
show("generatePrimeSync rem above add", () =>
	crypto.generatePrimeSync(8, { add: 12n, rem: 13n }),
);
show("generatePrimeSync rem equal to add", () =>
	crypto.generatePrimeSync(8, { add: 12n, rem: 12n }),
);
show("generatePrimeSync add 0", () => crypto.generatePrimeSync(8, { add: 0n }));
show("generatePrimeSync empty add", () =>
	crypto.generatePrimeSync(8, { add: Buffer.alloc(0) }),
);
show("generatePrimeSync negative add", () => crypto.generatePrimeSync(8, { add: -12n }));
show("generatePrime without callback", () => crypto.generatePrime(8));
show("generatePrime bad callback", () => crypto.generatePrime(8, {}, 1));
show("generatePrime 0", () => crypto.generatePrime(0, () => {}));
show("generatePrime number options", () => crypto.generatePrime(8, 1, () => {}));
show("generatePrime add too wide", () =>
	crypto.generatePrime(8, { add: 1024n }, () => {}),
);

// Node finishes thread-pool jobs in any order, so each callback starts the next one.
const steps = [
	(next) =>
		crypto.checkPrime(7n, (...args) =>
			next(`checkPrime 7n: ${args.length} ${args[0]} ${args[1]}`),
		),
	(next) =>
		crypto.checkPrime(9n, { checks: 3 }, (error, result) =>
			next(`checkPrime 9n: ${error} ${result}`),
		),
	(next) =>
		crypto.checkPrime(new Uint8Array([0x0b]), (error, result) =>
			next(`checkPrime bytes: ${error} ${result}`),
		),
	(next) =>
		crypto.generatePrime(32, { bigint: true }, (...args) =>
			next(
				`generatePrime bigint: ${args.length} ${args[0]} ${typeof args[1]} ${bits(args[1])}`,
			),
		),
	(next) =>
		crypto.generatePrime(32, (error, prime) =>
			next(
				`generatePrime ArrayBuffer: ${error} ${prime.byteLength} ${crypto.checkPrimeSync(prime)}`,
			),
		),
	(next) =>
		crypto.generatePrime(48, { safe: true, bigint: true }, (error, prime) =>
			next(
				`generatePrime safe: ${error} ${bits(prime)} ${crypto.checkPrimeSync((prime - 1n) / 2n)}`,
			),
		),
	(next) =>
		crypto.generatePrime(1, (error, prime) =>
			next(
				`generatePrime 1: ${String(error)} ${error.code} [${error.library}: ${error.reason}] ${prime}`,
			),
		),
	(next) =>
		crypto.generatePrime(8, { add: 0n }, (error, prime) =>
			next(`generatePrime add 0: ${String(error)} ${error.code} ${prime}`),
		),
];
const run = (index) => {
	if (index === steps.length) return;
	steps[index]((line) => {
		console.log(line);
		run(index + 1);
	});
};
run(0);
