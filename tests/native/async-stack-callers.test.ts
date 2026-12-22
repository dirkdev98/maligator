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

const fixture = "tests/local/async-stack-callers.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-async-stack-callers-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "async-stack-callers",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each(["compiled", "interpreted"] as const)(
	"lists the functions that await a resumed %s call where Node does",
	(backend) => {
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(binaries[backend])).toBe(expected);
		expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toBe(expected);
	},
);
