import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/prepared-typed-arrays/main.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-prepared-views-"));
let pair: BackendPairResult;
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "prepared-typed-arrays",
		outDir,
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { primordials: "mutable", realms: false, eval: false },
		}),
	});
});

it.each([
	["provides correct code units and writable realm-local buffers", "bytes-and-prototype"],
	["calls a separator's split hook", "separator"],
	["preserves a throwing lookup of the array mapper", "map-lookup"],
	["uses the array species when creating the mapped array", "species"],
	["looks up the character method when a mapper calls it", "character-method"],
	["reads the constructor before evaluating its arguments", "constructor-order"],
	["calls a replacement of the typed array factory", "from"],
])("%s", (_behavior, mode) => {
	const env = { MAL_TEST_CASE: mode };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
});

it("fills an unpublished typed array in a bounded loop", () => {
	const fixture = "tests/local/prepared-typed-arrays/fill.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const filled = buildBackendPairFromOneProgramImage({
		fixture,
		name: "prepared-typed-array-fill",
		outDir,
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { primordials: "locked", realms: false, eval: false },
		}),
	});
	for (const binary of [filled.compiled, filled.interpreted])
		expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
});
