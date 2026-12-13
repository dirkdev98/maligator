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
const FIXTURE = "tests/local/node-crypto-diffie-hellman.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-diffie-hellman-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-diffie-hellman",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const nodeOutput = nodeReferenceOutput([FIXTURE]);

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto Diffie-Hellman in %s code",
	(backend) => {
		it("agrees on keys, secrets, parameter checks and errors with Node", () => {
			expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toBe(nodeOutput);
		});
	},
);
