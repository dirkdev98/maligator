import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it.each([
	["a program changes", "called-method-rows", false],
	["a literal has and a program changes", "called-method-rows-literal", false],
	["eval code changes", "called-method-rows-eval", true],
] as const)("calls the method that %s behind a call site", (_, name, evalEnabled) => {
	const fixture = `tests/local/${name}.cjs`;
	const outDir = mkdtempSync(join(tmpdir(), `mal-${name}-`));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name,
			outDir,
			evalEnabled,
		});
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
