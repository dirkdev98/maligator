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
const FIXTURE = "tests/local/webcrypto-wrap-keys.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-webcrypto-wrap-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "webcrypto-wrap",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const nodeOutput = (scenario: string) =>
	nodeReference(scenario, () =>
		nodeReferenceOutput([FIXTURE], {
			env: { ...process.env, WEBCRYPTO_WRAP_CASE: scenario },
		}),
	);
describe.each(["compiled", "interpreted"] as const)(
	"WebCrypto key wrapping in %s code",
	(backend) => {
		it.each([
			[
				"aes-kw",
				"wraps and unwraps raw keys with imported, generated and derived AES-KW keys",
			],
			["jwk", "wraps JWKs with AES-KW padding and AES-GCM"],
			["asymmetric", "wraps Ed25519 PKCS#8 and SPKI keys with AES-GCM"],
			["errors", "rejects invalid wrapKey and unwrapKey calls"],
		])("%s: %s like Node", (scenario) => {
			const env = { WEBCRYPTO_WRAP_CASE: scenario, ...STRESS_ENV };
			expect(runToStdout(binaries[backend], { env })).toBe(nodeOutput(scenario));
		});
	},
);
