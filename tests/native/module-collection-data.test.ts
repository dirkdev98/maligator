import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/module-collection-data/main.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-module-collections-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		name: "module-collections",
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, primordials: "mutable" },
		}),
	});
}, 120_000);

test.each([
	["preserves collection insertion and duplicate semantics", "ordinary"],
	["passes the original entries to a replacement constructor", "constructor"],
	["throws at the constructor when it is replaced with a nonconstructor", "invalid"],
	["lets replacement adders observe each entry", "adders"],
	["iterates input through the current array iterator", "iterator"],
])("%s", (_behavior, scenario) => {
	const env = { ...STRESS_ENV, COLLECTION_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const backend of ["compiled", "interpreted"] as const)
		expect(runToStdout(pair[backend], { env }), backend).toBe(expected);
});
