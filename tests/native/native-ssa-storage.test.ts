import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/native-ssa-storage.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-ssa-storage-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("independent native SSA storage", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture,
			name: "native-ssa-storage",
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({}),
			outDir,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves scalar arithmetic, loop transport, and suspended heap locals", () => {
		for (const binary of [compiled, interpreted]) {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binary, {
						env: {
							...stress,
							MAL_HOST_GC: "1",
							...(binary === compiled ? { MAL_ALLOC_FAIL_TEST: "1" } : {}),
						},
						timeoutMs: 60_000,
					}),
				).toBe(expected);
			}
		}
	});

	it("restores arguments, captures, this and immutable literals across direct eval and function splices", () => {
		const evalFixture = "tests/local/native-compact-suspension-eval.js";
		const evalExpected = nodeReferenceOutput([evalFixture]);
		const pair = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture: evalFixture,
			name: "native-compact-suspension-eval",
			mainFile: HOST_MAIN,
			config: preparedNativeEvalConfig(),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(binary, {
						env: { ...stress, MAL_HOST_GC: "1" },
						timeoutMs: 60_000,
					}),
				).toBe(evalExpected);
	}, 600_000);
});
