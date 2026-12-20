import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/outer-cell-reads/entry.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-outer-cell-reads-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "outer-cell-reads",
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
		outDir,
	});
});

it.each(["compiled", "interpreted"] as const)(
	"matches Node for outer cell reads, factory methods and CommonJS named imports (%s)",
	(backend) => {
		expect(runToStdout(pair[backend])).toBe(expected);
		expect(runToStdout(pair[backend], { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
			expected,
		);
	},
);
