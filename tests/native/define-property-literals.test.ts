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

const fixture = "tests/local/define-property-literals.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-define-property-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		name: "define-property-literals",
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, primordials: "mutable" },
		}),
	});
}, 120_000);

test.each([
	["defines data and accessors from a literal descriptor", "ordinary"],
	["completes a descriptor with data from its prototype", "inheritedData"],
	["reads inherited getters in order on the descriptor", "inheritedGetters"],
	["keeps its values while an inherited getter collects", "collectingGetter"],
	["passes on what an inherited getter throws", "throwingGetter"],
	["gives a replacement the descriptor object", "replaced"],
	["throws when the method is gone", "notCallable"],
])("%s", (_behavior, scenario) => {
	const env = { ...STRESS_ENV, DEFINE_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
	for (const backend of ["compiled", "interpreted"] as const)
		expect(runToStdout(pair[backend], { env }), backend).toBe(expected);
});
