import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	HOST_MAIN,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-join-"));
const fixture = "tests/local/array-join-dense.js";
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Array join", () => {
	let compiled: string;
	let interpreted: string;
	let nodeOutput: string;
	beforeAll(() => {
		nodeOutput = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "array-join-dense",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			nativeStackRoots: "precise",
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
