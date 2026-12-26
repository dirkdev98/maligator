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

const outDir = mkdtempSync(join(tmpdir(), "mal-array-callback-loops-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	["array-callback-loops.mjs", {}],
	["array-callback-loops.cjs", {}],
	["array-callback-loops-compiled.mjs", { realms: true, eval: true }],
	["array-callback-loop-traces.mjs", {}],
	["array-callback-loops-mutable.mjs", { primordials: "mutable" }],
	[
		"array-callback-loops-mutable.mjs",
		{ primordials: "mutable", realms: true, eval: true },
	],
] as const)("callbacks of array methods in %s with %o", (file, engine) => {
	const fixture = `tests/local/${file}`;
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let expected: string;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: [file.replaceAll(".", "-"), ...Object.keys(engine)].join("-"),
			outDir,
			config: resolveBuildConfig({ engine }),
		});
		expected = nodeReferenceOutput([fixture]);
	});

	it.each(["compiled", "interpreted"] as const)("match Node when %s", (mode) => {
		expect(runToStdout(binaries[mode])).toBe(expected);
	});

	it.each(["compiled", "interpreted"] as const)(
		"match Node when %s with a collection at every safepoint",
		(mode) => {
			expect(runToStdout(binaries[mode], { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
				expected,
			);
		},
	);
});
