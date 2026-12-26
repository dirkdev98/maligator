import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-checked-array-integers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = "tests/local/checked-array-integers.cjs";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});
it.each(["mutable", "locked"] as const)(
	"preserves Array writes and Number fallback with %s primordials",
	(primordials) => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: `checked-array-integers-${primordials}`,
			outDir,
			config: resolveBuildConfig({ engine: { primordials } }),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env, timeoutMs: 60000 })).toBe(expected);
	},
	300000,
);
