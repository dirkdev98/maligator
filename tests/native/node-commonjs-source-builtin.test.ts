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

it.each(["commonjs.cjs", "module.mjs", "await.mjs"])(
	"loads source built-ins from a CommonJS dependency of %s",
	(entry) => {
		const fixture = join("tests/local/source-builtin-require", entry);
		const expected = nodeReferenceOutput([fixture]);
		const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-source-builtin-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				outDir,
				name: entry,
				config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
			});
			for (const binary of [pair.compiled, pair.interpreted])
				expect(runToStdout(binary)).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
);
