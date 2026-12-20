import { beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/captured-string-cells.mjs";
let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "captured-string-cells",
		evalEnabled: false,
	});
});

it.each(["compiled", "interpreted"] as const)(
	"matches Node for captured String appends, splits and cells that leave String (%s)",
	(backend) => {
		expect(runToStdout(binaries[backend])).toBe(expected);
	},
);

it.each(["compiled", "interpreted"] as const)(
	"keeps captured String cells intact under GC stress (%s)",
	(backend) => {
		expect(runToStdout(binaries[backend], { env: STRESS_ENV, timeoutMs: 60000 })).toBe(
			expected,
		);
	},
);
