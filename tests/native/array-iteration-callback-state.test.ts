import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/array-iteration-callback-state.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-iteration-callback-state-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Array iteration expanded around stateful callbacks", () => {
	it("keep callback order, early exits, throws and captured writes", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-iteration-callback-state",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { timeoutMs: 60000 })).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		}
	}, 600000);
});
