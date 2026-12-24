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

it("formats BigInts, arrays, also inside themselves, and typed arrays with the options of the call", () => {
	const fixture = "tests/local/intl-locale-string-callers.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-locale-callers-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "intl-locale-string-callers",
			config: resolveBuildConfig({
				engine: {
					eval: false,
					primordials: "mutable",
					intl: { enabled: true, features: ["number-format"] },
				},
			}),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
