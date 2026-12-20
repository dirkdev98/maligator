import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildNativeBinaryResult,
	HOST_MAIN,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const expected = ["module-loop-bindings PASS"];

describe("module-level loops in numeric regions", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/module-loop-bindings.mjs",
			name: "module-loop-bindings",
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("matches the original loops through entry declines, restarts and exits", () => {
		assertExactLines(runToStdout(compiled), expected);
		assertExactLines(runToStdout(interpreted), expected);
	});

	it("writes the bindings back when collection stress polls the loops out", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});
});

it("publishes conditional closure writes at region exits and iteration restarts", () => {
	const fixture = "tests/local/captured-numeric-loop.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const { binaryPath } = buildNativeBinaryResult({
		name: "captured-numeric-loop",
		fixture,
		production: true,
		mainFile: HOST_MAIN,
		config: resolveBuildConfig({}),
	});
	expect(runToStdout(binaryPath)).toBe(expected);
	expect(runToStdout(binaryPath, { env: STRESS_ENV })).toBe(expected);
});
