import { beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/loop-checksum-joins.mjs";
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;

beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "loop-checksum-joins",
		production: true,
		toolchainBridge: false,
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
	});
});

it("matches Node through throws, bound coercions and counter writes", () => {
	const expected = nodeReferenceOutput([fixture]);
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary)).toBe(expected);
});
