import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("forwards and consumes record results through direct entries under GC stress", () => {
	const fixture = "tests/local/record-result-forwarding.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-record-forwarding-"));
	try {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "record-result-forwarding",
			outDir,
			// Keep exact call targets available as in a default CLI build.
			config: resolveBuildConfig({ engine: { eval: false } }),
			nativeStackRoots: "precise",
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
