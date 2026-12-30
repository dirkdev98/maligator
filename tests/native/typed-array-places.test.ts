import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/typed-array-places.mjs";

describe.each([
	["conservative", "locked"],
	["precise", "locked"],
	["precise", "mutable"],
] as const)("with %s roots and %s built-ins", (nativeStackRoots, primordials) => {
	it("takes elements from whatever comes where a module only puts typed arrays", () => {
		const binary = buildNativeBinary({
			fixture,
			name: `typed-array-places-${nativeStackRoots}-${primordials}`,
			nativeStackRoots,
			config: resolveBuildConfig({ engine: { primordials } }),
		});
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	});
});
