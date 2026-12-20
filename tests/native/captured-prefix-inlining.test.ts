import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("keeps getter effects and closure identity across a re-entered captured prefix", () => {
	const fixture = "tests/local/captured-prefix-inlining.cjs";
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "captured-prefix-inline",
		config: resolveBuildConfig({
			engine: {
				primordials: "locked",
				eval: false,
				realms: false,
				intl: { enabled: false },
			},
		}),
	});
	for (const target of [pair.compiled, pair.interpreted]) {
		expect(runToStdout(target)).toBe(expected);
		expect(runToStdout(target, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	}
});
