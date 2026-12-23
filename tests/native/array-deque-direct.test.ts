import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	HOST_MAIN,
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-deque-direct-"));
const fixture = "tests/local/array-deque-direct.js";
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Array pop, shift and unshift", () => {
	let compiled: string;
	let interpreted: string;
	let nodeOutput: string;
	beforeAll(() => {
		nodeOutput = nodeReferenceOutput([fixture]);
		assertResultPass(nodeOutput);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-deque-direct",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			outDir,
		}));
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`preserves Array semantics in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(nodeOutput);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(nodeOutput);
		});
	}
});
