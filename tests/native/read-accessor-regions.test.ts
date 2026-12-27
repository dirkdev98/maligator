import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/read-accessor-regions.mjs";
const expected = nodeReferenceOutput([fixture]).trim();

describe("admitted class read-accessor regions", () => {
	it("preserves overrides, getters, defaults, failures, and retirement in both backends", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "read-accessor-regions",
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary).trim()).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV }).trim()).toBe(expected);
		}
	}, 600_000);

	it("re-admits an inner loop prefix and continues after element and field changes", () => {
		const fixture = "tests/local/read-accessor-nested-loop-prefixes.mjs";
		const expected = nodeReferenceOutput([fixture]).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "accessor-nested-loop-continuations",
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary).trim()).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV }).trim()).toBe(expected);
		}
	}, 600_000);

	it("continues the current iteration after a hole, retirement, or method change", () => {
		const fixture = "tests/local/read-accessor-loop-prefixes.mjs";
		const expected = nodeReferenceOutput([fixture]).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "accessor-loop-continuations",
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary).trim()).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV }).trim()).toBe(expected);
		}
	}, 600_000);
});
