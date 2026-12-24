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

const fixture = "tests/local/node-http-trailers.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-trailers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("gives requests and responses the trailers that ended their body", () => {
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-trailers",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(pair.compiled)).toBe(expected);
	expect(runToStdout(pair.interpreted)).toBe(expected);
});
