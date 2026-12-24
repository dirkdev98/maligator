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

const fixture = "tests/local/node-http-response-stream.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-response-stream-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("writes a ServerResponse to the streams it is assigned as Node does", () => {
	const expected = nodeReferenceOutput([fixture], { timeout: 20_000 });
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-response-stream",
		mainFile: HOST_MAIN,
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	}
});
