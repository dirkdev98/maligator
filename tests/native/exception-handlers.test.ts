import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/exception-handlers.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-exception-handlers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("an exception reaches the nearest handler through every kind of call", () => {
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "exception-handlers",
		outDir,
		mainFile: HOST_MAIN,
		evalEnabled: true,
	});
	const expected = nodeReferenceOutput([fixture]);
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	}
}, 600000);
