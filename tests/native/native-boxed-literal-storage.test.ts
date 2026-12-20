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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("immutable boxed literal ABI", () => {
	const fixture = "tests/local/native-boxed-literal-storage.js";
	const config = resolveBuildConfig({});
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-boxed-literals-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "native-boxed-literals-original",
			config,
			mainFile: HOST_MAIN,
			outDir,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves tags, signed zero, NaN, infinities, holes and BigInt errors across collection", () => {
		for (const binary of [compiled, interpreted])
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(binary, {
						env: { ...stress, MAL_HOST_GC: "1" },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
	});
});
