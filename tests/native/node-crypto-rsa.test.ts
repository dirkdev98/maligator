import { execFileSync } from "node:child_process";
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
const FIXTURE = "tests/local/node-crypto-rsa.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-rsa-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-rsa",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (backend: "compiled" | "interpreted", scenario: string) =>
	runToStdout(binaries[backend], {
		env: { NODE_CRYPTO_RSA_CASE: scenario, ...STRESS_ENV },
	});
const nodeOutput = (scenario: string, env: Record<string, string> = {}) =>
	execFileSync(process.execPath, [FIXTURE], {
		encoding: "utf8",
		env: { ...process.env, NODE_CRYPTO_RSA_CASE: scenario, ...env },
	});

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto RSA encryption and signatures in %s code",
	(backend) => {
		it.each([
			["roundtrip", "round-trips every padding, OAEP hash and key form"],
			["node-ciphertexts", "decrypts OAEP and PKCS#1 v1.5 ciphertexts Node made"],
			["deterministic", "matches Node's type-1, unpadded and implicit-rejection output"],
			["errors", "reports OpenSSL's padding, length and key errors"],
			[
				"signatures",
				"signs and verifies with SHA-1, SHA-224, small keys and any PSS salt",
			],
			["web-signatures", "signs with WebCrypto where ring cannot"],
			["generate", "generates and uses keys from 512 bits"],
			["rsa-pss", "generates, encodes and restricts rsa-pss keys"],
		])("%s: %s like Node", (scenario) => {
			expect(run(backend, scenario)).toBe(nodeOutput(scenario));
		});

		it("encrypts so Node decrypts", () => {
			const encrypted = run(backend, "encrypted");
			const decrypted = nodeOutput("decrypt", { NODE_CRYPTO_RSA_CIPHERTEXTS: encrypted });
			const labels = encrypted
				.trim()
				.split("\n")
				.map((line) => line.slice(0, line.lastIndexOf(" ")));
			expect(decrypted).toBe(labels.map((label) => `${label} maligator rsa\n`).join(""));
		});

		it("signs with each PSS salt length so Node verifies", () => {
			const signatures = run(backend, "pss-signatures");
			const verified = nodeOutput("verify", { NODE_CRYPTO_RSA_SIGNATURES: signatures });
			const labels = signatures
				.trim()
				.split("\n")
				.map((line) => line.slice(0, line.lastIndexOf(" ")));
			expect(verified).toBe(labels.map((label) => `${label} true\n`).join(""));
		});
	},
);
