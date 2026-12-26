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
const FIXTURE = "tests/local/webcrypto-secret-keys.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-webcrypto-secret-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "webcrypto-secret",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const nodeOutput = (scenario: string) =>
	nodeReference(scenario, () =>
		nodeReferenceOutput([FIXTURE], {
			env: { ...process.env, WEBCRYPTO_SECRET_CASE: scenario },
		}),
	);
describe.each(["compiled", "interpreted"] as const)(
	"WebCrypto secret keys in %s code",
	(backend) => {
		it.each([
			["ctr", "encrypts AES-CTR with WebCrypto's counter wrap"],
			["jwk", "round-trips AES and HMAC keys through JWK"],
			["generate", "generates AES and HMAC keys"],
			["hkdf", "derives HKDF bits"],
			["hidden", "keeps key bytes out of inspection and reflection"],
			["derive-key", "derives AES and HMAC keys from PBKDF2 and HKDF"],
		])("%s: %s like Node", (scenario) => {
			const env = { WEBCRYPTO_SECRET_CASE: scenario, ...STRESS_ENV };
			expect(runToStdout(binaries[backend], { env })).toBe(nodeOutput(scenario));
		});
	},
);
