import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/direct-entry-abi.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-direct-entry-abi-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("calls between known functions", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture,
			name: "direct-entry-abi",
			config: resolveBuildConfig({}),
			outDir,
			mainFile: HOST_MAIN,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserve calls, captures, arguments, exceptions, and GC behavior", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary, { env: { MAL_HOST_GC: "1" } })).toBe(expected);
			expect(
				runToStdout(binary, {
					env: { MAL_HOST_GC: "1", ...STRESS_ENV },
					timeoutMs: 60_000,
				}),
			).toBe(expected);
		}
	});
});

describe("opaque loop callbacks", () => {
	function buildLocked(fixture: string, name: string): string {
		return buildNativeBinary({
			fixture,
			name,
			production: true,
			config: resolveBuildConfig({
				engine: { eval: false, realms: false, primordials: "locked" },
			}),
			outDir,
		});
	}

	it("receive their current receiver, arguments and exception handler", () => {
		const source = "tests/local/loop-callbacks.mjs";
		const binary = buildLocked(source, "loop-callbacks");
		const expected = nodeReferenceOutput([source]);
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	}, 300_000);

	it("overflow the stack with a RangeError the caller can catch", () => {
		const source = "tests/local/loop-callback-overflow.mjs";
		const binary = buildLocked(source, "loop-callback-overflow");
		const expected = nodeReferenceOutput([source]);
		expect(runToStdout(binary)).toBe(expected);
		// Each collection scans every frame, so one at every poll is quadratic in the depth.
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_GC_STRESS: "64" } })).toBe(
			expected,
		);
	}, 300_000);
});
