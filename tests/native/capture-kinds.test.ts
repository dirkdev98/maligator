import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

test("captured copies and cells preserve Node behavior in native and portable code", () => {
	const fixture = "tests/local/capture-kinds.cjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-capture-kinds-"));
	try {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "capture-kinds",
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const executable of [compiled, interpreted])
			expect(runToStdout(executable, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 120_000);
