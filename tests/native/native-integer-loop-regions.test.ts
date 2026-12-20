import { beforeAll, describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["native-integer-loop-regions PASS"];

describe.each(["mutable", "locked"] as const)(
	"native safe-integer loop regions with %s primordials",
	(primordials) => {
		let compiled: string;
		let interpreted: string;

		beforeAll(() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture: "tests/local/native-integer-loop-regions.js",
				name: `native-integer-loop-regions-${primordials}`,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			({ compiled, interpreted } = pair);
		}, 600_000);

		it("matches double semantics through every guard", () => {
			assertExactLines(runToStdout(compiled), expected);
		});

		it(
			"returns polled iterations to the original loop under collection stress",
			() => {
				assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
			},
			scaledNativeRunTimeoutMs(undefined, { ...process.env, ...STRESS_ENV }) + 10_000,
		);

		it("matches the interpreted semantics", () => {
			assertExactLines(runToStdout(interpreted), expected);
		});
	},
);
