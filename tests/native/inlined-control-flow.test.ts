import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/inlined-control-flow.js";
// Collecting at every safepoint is too slow under the sanitizers; verifying each
// collection still catches a missed root.
const gcEnvironment =
	process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
		? { MAL_GC_VERIFY: "1" }
		: STRESS_ENV;

describe("callees copied into their callers with their loops", () => {
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-inlined-control-flow-"));
	let binaries: { compiled: string; interpreted: string };

	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "inlined-control-flow",
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		});
	});

	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each(["compiled", "interpreted"] as const)(
		"keeps loop results, exceptions leaving a copy, stacks and arguments %s, also under GC stress",
		(backend) => {
			for (const env of [{}, gcEnvironment])
				expect(runToStdout(binaries[backend], { env, timeoutMs: 120_000 })).toBe(
					expected,
				);
		},
	);
});
