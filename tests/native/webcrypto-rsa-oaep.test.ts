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
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();
const FIXTURE = "tests/local/webcrypto-rsa-oaep.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-webcrypto-rsa-oaep-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "webcrypto-rsa-oaep",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (backend: "compiled" | "interpreted", scenario: string) =>
	runToStdout(binaries[backend], {
		env: { WEBCRYPTO_RSA_OAEP_CASE: scenario, ...STRESS_ENV },
	});
const nodeOutput = (scenario: string, env: Record<string, string> = {}) =>
	nodeReferenceOutput([FIXTURE], {
		env: { ...process.env, WEBCRYPTO_RSA_OAEP_CASE: scenario, ...env },
	});

describe.each(["compiled", "interpreted"] as const)(
	"WebCrypto RSA-OAEP in %s code",
	(backend) => {
		it.each([
			["keys", "imports and exports RSA-OAEP keys with every hash and format"],
			["roundtrip", "encrypts and decrypts with every hash and label"],
			["node-ciphertexts", "decrypts ciphertexts and a wrapped key Node made"],
			["generate", "generates key pairs from 512 bits and splits their usages"],
			["wrap", "wraps and unwraps AES and HMAC keys in raw and JWK form"],
			["errors", "rejects mismatched keys, usages, JWK members and ciphertexts"],
		])("%s: %s like Node", (scenario) => {
			expect(run(backend, scenario)).toBe(
				nodeReference(scenario, () => nodeOutput(scenario)),
			);
		});

		it("encrypts so Node decrypts", () => {
			const encrypted = run(backend, "encrypted");
			const hashes = encrypted
				.trim()
				.split("\n")
				.map((line) => line.split(" ")[0]);
			const expectedHashes = ["SHA-1", "SHA-256", "SHA-384", "SHA-512"];
			expect(hashes.toSorted()).toEqual(expectedHashes);
			const decrypted = nodeOutput("decrypt", {
				WEBCRYPTO_RSA_OAEP_CIPHERTEXTS: encrypted,
			});
			expect(decrypted).toBe(hashes.map((hash) => `${hash} maligator rsa\n`).join(""));
		});
	},
);
