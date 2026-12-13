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
const FIXTURE = "tests/local/node-crypto-primes.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-primes-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-primes",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const nodeOutput = nodeReferenceOutput([FIXTURE]);

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto primes in %s code",
	(backend) => {
		it("tests and generates primes and rejects options like Node", () => {
			expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toBe(nodeOutput);
		});
	},
);
