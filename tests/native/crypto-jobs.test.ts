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

// WebCrypto's bulk work and node:crypto's callback forms run as blocking jobs over a copy of the
// input, small inputs inline and large ones on the pool. Each case prints what Node prints for the
// same calls.
const FIXTURE = "tests/local/crypto-jobs.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-crypto-jobs-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "crypto-jobs",
		mainFile: HOST_MAIN,
		evalEnabled: true,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const nodeOutput = (selection: string) =>
	nodeReferenceOutput([FIXTURE], {
		env: { ...process.env, MAL_TEST_CRYPTO_JOBS_CASE: selection },
	});

describe.each(["compiled", "interpreted"] as const)(
	"crypto jobs in %s code",
	(backend) => {
		it.each([
			["uses the input as it was when the call started", "inputCopiedAtCall"],
			["settles results after the caller's microtasks, like Node", "settleOrder"],
			["calls node:crypto callbacks with Node's results", "callbacks"],
			["keeps a key for its jobs after the program drops it", "keyOutlivesItsObject"],
		])("%s", (_behaviour, selection) => {
			const expected = nodeOutput(selection);
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(binaries[backend], {
						env: { ...stress, MAL_TEST_CRYPTO_JOBS_CASE: selection },
					}),
				).toBe(expected);
		});
	},
);
