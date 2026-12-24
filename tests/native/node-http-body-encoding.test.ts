import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-body-encoding.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-body-encoding-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("writes text in the encoding a request or response names", () => {
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-body-encoding",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(pair.compiled)).toBe(expected);
	expect(runToStdout(pair.interpreted)).toBe(expected);
});
