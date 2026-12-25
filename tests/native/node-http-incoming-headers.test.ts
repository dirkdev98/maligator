import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-incoming-headers.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-incoming-headers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("gives incoming fields the shapes and defaults of Node and keeps a __proto__ field out of them, as Node does", () => {
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-incoming-headers",
		mainFile: HOST_MAIN,
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});
