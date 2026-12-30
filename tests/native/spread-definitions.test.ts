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

const fixture = "tests/local/spread-definitions.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-spread-definitions-"));
let expected: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["conservative", "precise"] as const)("%s roots", (nativeStackRoots) => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;

	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: `spread-definitions-${nativeStackRoots}`,
			nativeStackRoots,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: false, realms: false },
			}),
			outDir,
		});
	}, 600_000);

	it("copies any source and then defines the rest of the literal in order", () => {
		expect(runToStdout(pair.compiled)).toBe(expected);
		expect(runToStdout(pair.interpreted)).toBe(expected);
	});

	it.each(["compiled", "interpreted"] as const)(
		"keeps the values of a copy alive while its source runs code, %s",
		(engine) => {
			expect(runToStdout(pair[engine], { env: STRESS_ENV })).toBe(expected);
		},
	);
});
