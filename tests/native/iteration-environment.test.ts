import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/iteration-environment.js";

describe("per-iteration callback environments", () => {
	let targets: Record<"compiled" | "interpreted" | "embedded interpreted", string>;
	let expected: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const config = resolveBuildConfig({});
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "iteration-environment",
			config,
		});
		// Wire images omit closure capture layouts, so only an embedded image runs the
		// interpreter in a closure's selected-owner creation environment.
		const embedded = buildNativeBinaryResult({
			fixture,
			name: "iteration-environment-embedded",
			compiled: false,
			config,
		});
		targets = {
			compiled: pair.compiled,
			interpreted: pair.interpreted,
			"embedded interpreted": embedded.binaryPath,
		};
	});

	it.each(["compiled", "interpreted", "embedded interpreted"] as const)(
		"preserves closure snapshots, identity, abrupt completion and suspended loop heads in the %s backend",
		(backend) => {
			expect(runToStdout(targets[backend], { env: STRESS_ENV })).toBe(expected);
		},
	);
});
