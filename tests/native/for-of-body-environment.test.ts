import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/for-of-body-environment.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-for-of-body-environment-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("for-of environments with captured body bindings", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "for-of-body-environment",
			outDir,
			evalEnabled: true,
		}));
		expected = nodeReferenceOutput([fixture]);
	});

	for (const mode of ["compiled", "interpreted"] as const) {
		it(`matches Node for captured bindings and iterator close order in ${mode} mode`, () => {
			const binary = mode === "compiled" ? compiled : interpreted;
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		});
	}
});
