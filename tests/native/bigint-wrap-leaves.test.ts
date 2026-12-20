import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("preserves wrapping BigInt results, loop state and conversion order across backends", () => {
	const fixture = "tests/local/bigint-wrap-leaves.js";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-bigint-wrap-leaves-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "bigint-wrap-leaves",
			nativeStackRoots: "precise",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("calls a replaced BigInt wrapping builtin in an async loop", () => {
	const fixture = "tests/local/bigint-wrap-mutable.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-bigint-wrap-mutable-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "bigint-wrap-mutable",
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);
