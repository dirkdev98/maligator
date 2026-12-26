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

const outDir = mkdtempSync(join(tmpdir(), "mal-calls-in-loops-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["calls-in-loops.mjs", {}],
	["calls-in-loops.cjs", { primordials: "mutable" }],
] as const)("calls in the loops of %s with %o", (file, engine) => {
	const fixture = `tests/local/${file}`;
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let expected: string;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: file.replaceAll(".", "-"),
			outDir,
			config: resolveBuildConfig({ engine }),
		});
		expected = nodeReferenceOutput([fixture]);
	});

	it.each(["compiled", "interpreted"] as const)("match Node when %s", (mode) => {
		expect(runToStdout(binaries[mode])).toBe(expected);
	});

	it("match Node with a collection at every safepoint", () => {
		expect(runToStdout(binaries.compiled, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
			expected,
		);
	});
});
