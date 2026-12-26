import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-collection-loops-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	{ what: "collections that change under them", name: "loops", primordials: "locked" },
	{ what: "changed prototypes", name: "protocol", primordials: "mutable" },
] as const)("loops, patterns and tests over $what", ({ name, primordials }) => {
	const fixture = `tests/local/native-collection-${name}.mjs`;
	let expected: string;
	let binaries: BackendPairResult;

	beforeAll(() => {
		expected = nodeReferenceOutput(["--expose-gc", fixture]);
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name,
			outDir,
			config: resolveBuildConfig({ engine: { primordials } }),
		});
	});

	it.each([
		["compiled", "compiled", {}],
		["interpreted", "interpreted", {}],
		["with a small nursery", "compiled", { MAL_GC_NURSERY_MAX_BYTES: "4194304" }],
		["under MAL_GC_STRESS + MAL_GC_VERIFY", "compiled", STRESS_ENV],
	] as const)("matches Node %s", (_, backend, env) => {
		const output = runToStdout(binaries[backend], {
			env: { ...env, MAL_HOST_GC: "1" },
			timeoutMs: 60_000,
		});
		expect(output).toBe(expected);
	});
});
