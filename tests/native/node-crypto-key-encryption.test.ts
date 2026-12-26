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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const FIXTURE = "tests/local/node-crypto-key-encryption.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-key-encryption-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-key-encryption",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (backend: "compiled" | "interpreted", scenario: string) =>
	runToStdout(binaries[backend], {
		env: { NODE_CRYPTO_KEY_ENCRYPTION_CASE: scenario, ...STRESS_ENV },
	});
const nodeOutput = (scenario: string, env: Record<string, string> = {}) =>
	nodeReferenceOutput([FIXTURE], {
		env: { ...process.env, NODE_CRYPTO_KEY_ENCRYPTION_CASE: scenario, ...env },
	});

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto private-key encryption in %s code",
	(backend) => {
		it.each([
			["import", "decrypts legacy PEM and PKCS#8 keys Node encrypted"],
			["export", "writes PBES2 and legacy PEM layouts that round-trip"],
			["generate", "encrypts generated private keys"],
			["errors", "reports Node's option and cipher errors"],
			["tls", "loads legacy encrypted keys into a secure context"],
		])("%s: %s like Node", (scenario) => {
			expect(run(backend, scenario)).toBe(nodeOutput(scenario));
		});

		it("encrypts keys so Node decrypts them", () => {
			const encrypted = run(backend, "interop-export");
			const decrypted = nodeOutput("interop-import", {
				NODE_CRYPTO_ENCRYPTED_KEYS: encrypted,
			});
			const identities = (output: string) =>
				output
					.trim()
					.split("\n")
					.map((line) => {
						const [label, fingerprint] = JSON.parse(line) as [string, string];
						return `${label} ${fingerprint}`;
					})
					.sort();
			const expected = identities(nodeOutput("interop-export"));
			expect(identities(encrypted)).toEqual(expected);
			expect(decrypted.trim().split("\n").sort()).toEqual(expected);
		});
	},
);
