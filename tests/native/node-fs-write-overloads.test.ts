import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("matches Node's descriptor write and read overloads and their range checks", () => {
	const fixture = "tests/local/node-fs-write-overloads.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-write-overloads-build-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "node-fs-write-overloads",
			config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
