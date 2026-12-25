import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-ended-destroy.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-ended-destroy-"));
let binaries: { compiled: string; interpreted: string };
let expected: string;
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-ended-destroy",
		mainFile: HOST_MAIN,
		outDir,
	});
	expected = nodeReferenceOutput([fixture]);
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each(["compiled", "interpreted"] as const)(
	"sends what a response wrote before its handler closes the connection, in %s code",
	(backend) => {
		for (const env of [{}, STRESS_ENV])
			expect(runToStdout(binaries[backend], { env })).toBe(expected);
	},
);
