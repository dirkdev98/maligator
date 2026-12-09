import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
const FIXTURE = "tests/local/node-crypto-ecdh.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-ecdh-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-ecdh",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (backend: "compiled" | "interpreted", scenario: string) =>
	runToStdout(binaries[backend], {
		env: { NODE_CRYPTO_ECDH_CASE: scenario, ...STRESS_ENV },
	});
const nodeOutput = (scenario: string) =>
	execFileSync(process.execPath, [FIXTURE], {
		encoding: "utf8",
		env: { ...process.env, NODE_CRYPTO_ECDH_CASE: scenario },
	});

/** The fixture's signing keys, as Node verifies Maligator's signatures with them. */
const SIGNING_KEYS = {
	secp256k1: {
		x: "Q8xwOcaPR48YvFCPxhhJujMR5B6rSfB59F0HrAuLPng",
		y: "W2PtsHia1VGqEJqFr3FHhj8KJ47GAmu6tKKIoqZz9Po",
	},
	"P-521": {
		x: "AW5xGuiURPkg0OM3DXHV8pfDGwOxxefsW3NsNsvyHP5Io0hxCHN2DpZQW2X5YZlCjT9arCLsXH2Y41pyGS5pwhXG",
		y: "AfGiLNSaimDLbmdk2RAmfM7ic2t8DfPmjMde7kwUj_hNRjBoqLJ5Q8g5a8NDOsqDNslU8Z3OGdSNseooY_1Hlypq",
	},
} as const;

function nodeVerifies(line: string): boolean {
	const [curve, hash, dsaEncoding, signature] = line.split(" ") as [
		keyof typeof SIGNING_KEYS,
		string,
		"der" | "ieee-p1363",
		string,
	];
	const key = createPublicKey({
		key: { kty: "EC", crv: curve, ...SIGNING_KEYS[curve] },
		format: "jwk",
	});
	return verify(
		hash,
		Buffer.from("maligator elliptic curves"),
		{ key, dsaEncoding },
		Buffer.from(signature, "hex"),
	);
}

const labels = (output: string) =>
	output
		.trim()
		.split("\n")
		.map((line) => line.split(" ").slice(0, 3).join(" "));

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto ECDH and X25519 in %s code",
	(backend) => {
		it.each([
			["keys", "generates, imports and exports P-521, secp256k1 and X25519 keys"],
			["diffie-hellman", "agrees on secrets with crypto.diffieHellman"],
			["sign", "signs and verifies with every curve and SHA-2 digest"],
			["ecdh", "agrees on secrets and converts points with createECDH"],
			["web-push", "encrypts RFC 8291's Web Push message with createECDH"],
		])("%s: %s like Node", (scenario) => {
			expect(run(backend, scenario)).toBe(nodeOutput(scenario));
		});

		it("signs with secp256k1 and P-521 so Node verifies", () => {
			const output = run(backend, "signatures");
			expect(labels(output)).toEqual(labels(nodeOutput("signatures")));
			for (const line of output.trim().split("\n")) expect(nodeVerifies(line)).toBe(true);
		});
	},
);
