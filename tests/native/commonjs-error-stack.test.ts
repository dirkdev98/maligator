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

it("matches CommonJS paths and constructor names in stack strings and CallSites", () => {
	const fixture = "tests/local/commonjs-error-stack/main.cjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-stack-"));
	// Compare frame identity and display while each compiler retains its source token columns.
	const frames = (output: string) => output.replace(/:\d+:\d+\)/g, ")");
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "commonjs-error-stack",
			config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(frames(runToStdout(binary, { env }))).toBe(frames(expected));
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
