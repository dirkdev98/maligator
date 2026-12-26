import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/inlined-number-result.mjs";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

it.each(["mutable", "locked"] as const)(
	"preserves store-to-call effects with %s primordials",
	(primordials) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-inlined-number-result-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "inlined-number-result",
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			expect(runToStdout(pair.compiled)).toBe(expected);
			expect(runToStdout(pair.compiled, { env: STRESS_ENV })).toBe(expected);
			expect(runToStdout(pair.interpreted, { env: STRESS_ENV })).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
);
