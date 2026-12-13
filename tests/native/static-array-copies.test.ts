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

it("preserves array copy freshness, aliases, holes, coercions and skipped getters", () => {
	const fixture = "tests/local/static-array-copies.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-static-array-copies-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "static-array-copies",
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600000);
