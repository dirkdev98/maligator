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

describe("proven boxed String operations", () => {
	const fixture = "tests/local/native-proven-string-comparisons.js";
	const config = resolveBuildConfig({ engine: { primordials: "locked" } });
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-proven-string-compare-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			config,
			name: "proven-string-original",
			mainFile: HOST_MAIN,
			outDir,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves UTF-16 operations, concatenation, operand effects and roots across collection", () => {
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
