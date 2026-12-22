import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { matchingNativeSymbols } from "../helpers/native-symbols.ts";

const cli = path.resolve(import.meta.dirname, "../../src/index.ts");

it.each([
	[
		"random methods on the globals and module",
		false,
		`import nodeCrypto, { getRandomValues, randomUUID, randomInt, randomFill, randomFillSync, randomBytes } from "node:crypto";
const target = new Uint8Array(0);
console.log(nodeCrypto.randomUUID === randomUUID, randomUUID !== crypto.randomUUID);
console.log(nodeCrypto.getRandomValues === getRandomValues, getRandomValues !== crypto.getRandomValues);
console.log(crypto.randomUUID.length, globalThis.crypto.randomUUID().length, randomUUID().length);
console.log(crypto.getRandomValues(target) === target, getRandomValues(target) === target);
for (const draw of [() => crypto.getRandomValues(), () => getRandomValues(), () => crypto.randomUUID.call(undefined)]) {
	try { draw(); } catch (error) { console.log(error.name, error.code); }
}
console.log(randomFillSync.length, randomFillSync(target) === target, randomBytes(4).length);
await new Promise(resolve => randomBytes(4, (error, bytes) => {
	console.log(error === null, bytes.length);
	resolve();
}));
await new Promise(resolve => randomFill(target, (error, filled) => {
	console.log(error === null, filled === target);
	resolve();
}));
await new Promise(resolve => randomInt(3, 4, (error, number) => {
	console.log(error === undefined, number);
	resolve();
}));`,
	],
	[
		"crypto reflection and WebCrypto singleton identity",
		true,
		`import nodeCrypto, { getRandomValues, randomUUID, subtle, webcrypto } from "node:crypto";
function flags(object, name) {
	const descriptor = Object.getOwnPropertyDescriptor(object, name);
	return descriptor && [descriptor.get?.name, descriptor.set?.name, descriptor.value?.name,
		descriptor.value?.length, descriptor.writable, descriptor.enumerable, descriptor.configurable];
}
const prototype = Object.getPrototypeOf(crypto);
console.log(JSON.stringify([
	flags(globalThis, "crypto"), flags(crypto, "randomUUID"),
	flags(prototype, "randomUUID"), flags(prototype, "getRandomValues"),
	flags(nodeCrypto, "randomUUID"), flags(nodeCrypto, "getRandomValues"),
	flags(nodeCrypto, "webcrypto"), flags(nodeCrypto, "subtle"),
]));
console.log(webcrypto === globalThis.crypto, subtle === crypto.subtle, crypto instanceof Crypto);
console.log(nodeCrypto.randomUUID === randomUUID, nodeCrypto.getRandomValues === getRandomValues);
console.log(Object.keys(nodeCrypto).includes("createCipheriv"), typeof subtle.digest);`,
	],
])(
	"links and runs a production build for %s",
	async (_name, fullCrypto, source) => {
		const cwd = mkdtempSync(path.join(tmpdir(), "mal-production-crypto-"));
		const entry = path.join(cwd, "main.mjs");
		const options = { cwd, encoding: "utf8" as const, timeout: 300_000 };
		try {
			writeFileSync(entry, source);
			const built = spawnSync(
				process.execPath,
				[cli, "build", entry, "--production"],
				options,
			);
			expect(built.status, built.stderr || built.error?.message).toBe(0);
			const executable = built.stdout.trim();
			expect(execFileSync(executable, [], options)).toBe(
				execFileSync(process.execPath, [entry], options),
			);
			const ciphers = await matchingNativeSymbols(
				executable,
				(symbol, type) => type === "T" && symbol === "mal_cipher_init",
			);
			if (fullCrypto) expect(ciphers).not.toEqual([]);
			else
				expectMissingOptimization("link only the Node exports a program reads", () =>
					expect(ciphers).toEqual([]),
				);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	},
	300_000,
);
