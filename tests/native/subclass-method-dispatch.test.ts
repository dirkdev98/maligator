import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("subclass method dispatch", () => {
	const fixture = "tests/local/subclass-method-dispatch.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-subclass-dispatch-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("guards subclass overrides and recursive methods, falling back when they change", () => {
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "subclass-method-dispatch",
			config: resolveBuildConfig({}),
			mainFile: HOST_MAIN,
			outDir,
		});
		expect(runToStdout(pair.compiled)).toBe(expected);
		expect(runToStdout(pair.interpreted)).toBe(expected);
	});
});
