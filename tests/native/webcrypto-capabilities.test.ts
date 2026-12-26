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
const outDir = mkdtempSync(join(tmpdir(), "mal-webcrypto-caps-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/webcrypto-capabilities.mjs",
		name: "webcrypto-caps",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe.each(["compiled", "interpreted"] as const)(
	"CryptoKey capabilities in %s code",
	(backend) => {
		it("exposes callable Web Crypto operations on the interface prototypes", () => {
			const env = { WEBCRYPTO_SCENARIO: "interfaces" };
			const expected = nodeReference("interfaces", () =>
				nodeReferenceOutput(["tests/local/webcrypto-capabilities.mjs"], {
					env: { ...process.env, ...env },
				}),
			);
			expect(runToStdout(binaries[backend], { env: { ...env, ...STRESS_ENV } })).toBe(
				expected,
			);
		});
		it("keeps permissions private when public metadata changes", () => {
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binaries[backend], { env })).toContain(
					"CRYPTO CAPABILITIES PASS",
				);
		});
	},
);
