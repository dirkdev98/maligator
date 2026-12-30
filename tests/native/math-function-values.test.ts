import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/math-function-values.mjs";

it("a Math function called as a value converts, counts and rejects its arguments as Node does", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-math-function-values-"));
	try {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "math-function-values",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);
