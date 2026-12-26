import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/iteration-environment.js";

describe("per-iteration callback environments", () => {
	let targets: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let expected: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const config = resolveBuildConfig({});
		targets = buildBackendPairFromOneProgramImage({
			fixture,
			name: "iteration-environment",
			config,
		});
	});

	it.each(["compiled", "interpreted"] as const)(
		"preserves closure snapshots, identity, abrupt completion and suspended loop heads in the %s backend",
		(backend) => {
			expect(runToStdout(targets[backend], { env: STRESS_ENV })).toBe(expected);
		},
	);
});
