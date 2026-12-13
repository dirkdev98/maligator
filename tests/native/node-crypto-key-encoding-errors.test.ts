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
const FIXTURE = "tests/local/node-crypto-key-encoding-errors.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-key-encoding-errors-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-key-encoding-errors",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const nodeOutput = nodeReferenceOutput([FIXTURE]);

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto key encoding options in %s code",
	(backend) => {
		it("rejects KeyObject export, equals and keygen encodings like Node", () => {
			expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toBe(nodeOutput);
		});
	},
);
